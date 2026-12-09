import { randomUUID } from "node:crypto";
import { link, open, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { sha256 } from "../wire/frames.js";
import type { Evidence } from "../station/ingest.js";
import { fields, object, type NightPlan } from "../station/schema.js";
import type { CaptureInput, NightReview } from "./night.js";

export function canonical(value: unknown): string {
  if (Array.isArray(value)) {
    return "[" + value.map(canonical).join(",") + "]";
  }
  if (value && typeof value === "object") {
    return "{" + Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, child]) => JSON.stringify(key) + ":" + canonical(child)).join(",") + "}";
  }
  const token = JSON.stringify(value);
  if (token === undefined) {
    throw new Error("invalid value in review record");
  }
  return token;
}

export interface Edition {
  schema: 1;
  night: string;
  planDigest: string;
  sources: NightReview["sources"];
  confirmed: { id: string; members: string[]; fromMs: number; throughMs: number }[];
  deskReview: { id: string; reason: string; members: string[] }[];
  scope: NightReview["counts"];
  exposure: NightReview["exposure"];
  digest: string;
}

export function makeEdition(plan: NightPlan, review: NightReview): Edition {
  if (review.night !== plan.night || review.status !== "ready") {
    throw new Error("publication requires all complete station captures for this night");
  }
  const payload: Omit<Edition, "digest"> = {
    schema: 1,
    night: plan.night,
    planDigest: sha256(canonical(plan)),
    sources: review.sources,
    confirmed: review.groups.filter(group => group.state === "confirmed")
      .map(({ id, members, fromMs, throughMs }) => ({ id, members, fromMs, throughMs })),
    deskReview: review.groups.filter(group => group.state !== "confirmed")
      .map(({ id, reason, members }) => ({ id, reason, members })),
    scope: review.counts,
    exposure: review.exposure,
  };
  return { ...payload, digest: sha256(canonical(payload)) };
}

const EDITION_FIELDS = ["schema", "night", "planDigest", "sources", "confirmed", "deskReview", "scope", "exposure", "digest"];

export function verifyEdition(raw: unknown, plan: NightPlan, review: NightReview): {
  verified: boolean;
  reasons: string[];
} {
  const row = object(raw, "edition");
  fields(row, EDITION_FIELDS, "edition");
  const { digest, ...payload } = row;
  const actual = makeEdition(plan, review);
  const reasons: string[] = [];
  if (digest !== sha256(canonical(payload))) {
    reasons.push("edition_digest");
  }
  for (const key of EDITION_FIELDS.filter(key => key !== "digest")) {
    const expected = actual[key as keyof Edition];
    if (!(key in payload) || canonical(payload[key]) !== canonical(expected)) {
      reasons.push(key);
    }
  }
  return { verified: reasons.length === 0, reasons };
}

export async function inspectEvidence(ref: Evidence, inputs: CaptureInput[]): Promise<string> {
  const source = inputs.find(item => item.station === ref.station);
  if (!source) {
    throw new Error("original capture not available for " + ref.station);
  }
  const { from, to, sha256: expected } = ref.span;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to <= from || to - from > 8300) {
    throw new Error("invalid evidence byte span");
  }
  const data = Buffer.alloc(to - from);
  const file = await open(source.path, "r");
  try {
    let filled = 0;
    while (filled < data.length) {
      const { bytesRead } = await file.read(data, filled, data.length - filled, from + filled);
      if (bytesRead === 0) {
        throw new Error("capture ends inside the evidence span");
      }
      filled += bytesRead;
    }
  } finally {
    await file.close();
  }
  if (sha256(data) !== expected) {
    throw new Error("evidence bytes no longer match " + ref.station);
  }
  return data.toString("hex");
}

export async function writeNew(path: string, text: string | Uint8Array): Promise<void> {
  const stage = join(dirname(path), "." + basename(path) + "." + randomUUID() + ".tmp");
  try {
    await writeFile(stage, text, { flag: "wx", mode: 0o600 });
    await link(stage, path);
  } finally {
    await unlink(stage).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") {
        throw error;
      }
    });
  }
}
