import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { encodeFrameBody, frameBytes, groupFrameBytes } from "./wire/frames.js";
import { integer, label, object, parsePlan, parseRecord, recordKind, type CaptureRecord } from "./station/schema.js";
import { explain, loadNight, type CaptureInput } from "./ledger/night.js";
import { canonical, inspectEvidence, makeEdition, verifyEdition, writeNew } from "./ledger/issue.js";

const commands = {
  encode: ["entries", "out"],
  review: ["plan", "capture", "chunk", "out"],
  compare: ["plan", "capture", "widths"],
  issue: ["plan", "capture", "chunk", "out"],
  verify: ["plan", "capture", "chunk", "edition"],
  explain: ["plan", "capture", "chunk", "id"],
  bundles: ["plan", "capture", "chunk"],
  group: ["plan", "capture", "chunk"],
  groups: ["plan", "capture", "chunk"],
} as const;

type Command = keyof typeof commands;

async function jsonFile(path: string): Promise<unknown> {
  const info = await stat(path);
  if (!info.isFile() || info.size > 12 * 1024 * 1024) {
    throw new Error("JSON input must be a regular file under twelve MiB");
  }
  return JSON.parse(await readFile(path, "utf8"));
}

export class Options {
  private readonly values = new Map<string, string[]>();

  constructor(tokens: string[], allowed: readonly string[]) {
    for (let i = 0; i < tokens.length; i += 2) {
      const key = tokens[i].startsWith("--") ? tokens[i].slice(2) : "";
      const value = tokens[i + 1];
      if (!allowed.includes(key) || !value || value.startsWith("--")) {
        throw new Error("invalid option " + tokens[i]);
      }
      const existing = this.values.get(key) ?? [];
      if (existing.length && key !== "capture") {
        throw new Error("repeated option: " + key);
      }
      existing.push(value);
      this.values.set(key, existing);
    }
  }

  required(key: string): string {
    const value = this.optional(key);
    if (value === undefined) {
      throw new Error("missing --" + key);
    }
    return value;
  }

  optional(key: string): string | undefined {
    return this.values.get(key)?.[0];
  }

  captures(): CaptureInput[] {
    const values = this.values.get("capture") ?? [];
    if (values.length === 0) {
      throw new Error("provide at least one --capture station=path");
    }
    return values.map(value => {
      const i = value.indexOf("=");
      if (i <= 0 || i === value.length - 1) {
        throw new Error("invalid capture mapping");
      }
      return { station: label(value.slice(0, i), "capture station"), path: value.slice(i + 1) };
    });
  }
}

export function chunkValue(text: string): number {
  if (!/^[1-9][0-9]*$/.test(text)) {
    throw new Error("chunk width must be a positive decimal integer");
  }
  return integer(Number(text), "chunk width", 1, 1024 * 1024);
}

function isGroupEnvelope(item: unknown): item is { group?: unknown; members?: unknown } {
  return typeof item === "object" && item !== null && !Array.isArray(item) &&
    ("group" in item || ((item as { type?: unknown }).type === "group" && "members" in item));
}

function encodeGroupEnvelope(item: { group?: unknown; members?: unknown }): Buffer {
  const listed = item.group ?? item.members;
  if (!Array.isArray(listed) || listed.length === 0 || listed.length > 64) {
    throw new Error("group envelope requires between one and sixty-four member records");
  }
  const bodies = listed.map(member => {
    const row = object(member, "group member");
    if (typeof row.type !== "string" || !Object.hasOwn(recordKind, row.type)) {
      throw new Error("unknown group member record type");
    }
    const kind = recordKind[row.type as CaptureRecord["type"]];
    const record = parseRecord(kind, row);
    return encodeFrameBody(kind, Buffer.from(JSON.stringify(record), "utf8"));
  });
  return groupFrameBytes(bodies);
}

function encode(value: unknown): Buffer {
  if (!Array.isArray(value) || value.length > 100000) {
    throw new Error("entries must be a capture record array");
  }
  const frames: Buffer[] = [];
  for (const item of value) {
    if (isGroupEnvelope(item)) {
      frames.push(encodeGroupEnvelope(item));
      continue;
    }
    const row = object(item, "record");
    if (typeof row.type !== "string" || !Object.hasOwn(recordKind, row.type)) {
      throw new Error("unknown record type");
    }
    const kind = recordKind[row.type as CaptureRecord["type"]];
    frames.push(frameBytes(kind, parseRecord(kind, row)));
  }
  return Buffer.concat(frames);
}

export async function run(argv: string[]): Promise<{ value: unknown; exitCode: number }> {
  const [first, ...tokens] = argv;
  if (!first || first === "--help") {
    return { value: { commands, input: "--capture station=filename; repeat for each station" }, exitCode: 0 };
  }
  if (!Object.hasOwn(commands, first)) {
    throw new Error("unknown command " + first);
  }
  const command = first as Command;
  const opts = new Options(tokens, commands[command]);
  if (command === "encode") {
    const data = encode(await jsonFile(opts.required("entries")));
    await writeNew(opts.required("out"), data);
    return { value: { bytes: data.length }, exitCode: 0 };
  }

  const plan = parsePlan(await jsonFile(opts.required("plan")));
  const captures = opts.captures();
  if (command === "compare") {
    const widths = opts.required("widths").split(",").map(chunkValue);
    if (widths.length < 2 || widths.length > 8 || new Set(widths).size !== widths.length) {
      throw new Error("provide two to eight distinct chunk widths");
    }
    const results: string[] = [];
    for (const width of widths) {
      results.push(canonical(await loadNight(plan, captures, width)));
    }
    const same = results.every(result => result === results[0]);
    return { value: { same, widths }, exitCode: same ? 0 : 3 };
  }

  const chunk = chunkValue(opts.optional("chunk") ?? "65536");
  const review = await loadNight(plan, captures, chunk);
  switch (command) {
    case "review": {
      const path = opts.optional("out");
      if (path) {
        await writeNew(path, JSON.stringify(review, null, 2) + "\n");
      }
      return { value: path ? { status: review.status, counts: review.counts } : review, exitCode: 0 };
    }
    case "issue": {
      const edition = makeEdition(plan, review);
      await writeNew(opts.required("out"), JSON.stringify(edition, null, 2) + "\n");
      return { value: { digest: edition.digest, confirmed: edition.confirmed.length }, exitCode: 0 };
    }
    case "verify": {
      const checked = verifyEdition(await jsonFile(opts.required("edition")), plan, review);
      return { value: checked, exitCode: checked.verified ? 0 : 3 };
    }
    case "explain": {
      const explanation = explain(review, opts.required("id"));
      const bytes = [];
      for (const ref of explanation.evidence) {
        bytes.push({ ...ref, hex: await inspectEvidence(ref, captures) });
      }
      const bundleBytes = [];
      for (const bundle of explanation.bundles) {
        const ref = { station: bundle.station, span: bundle.span, file: bundle.file };
        bundleBytes.push({
          station: bundle.station,
          ordinal: bundle.ordinal,
          memberCount: bundle.memberCount,
          ...bundle.span,
          hex: await inspectEvidence(ref, captures),
        });
      }
      return { value: { ...explanation, bytes, bundleBytes }, exitCode: 0 };
    }
    case "bundles":
    case "group":
    case "groups": {
      return {
        value: {
          status: review.status,
          bundles: review.bundles,
          merges: review.merges,
          reviewItems: review.reviewItems,
          groups: review.groups,
        },
        exitCode: 0,
      };
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  run(process.argv.slice(2)).then(({ value, exitCode }) => {
    process.stdout.write(JSON.stringify(value, null, 2) + "\n");
    process.exitCode = exitCode;
  }).catch((error: unknown) => {
    process.stderr.write(JSON.stringify({ error: (error as Error).message }) + "\n");
    process.exitCode = 2;
  });
}
