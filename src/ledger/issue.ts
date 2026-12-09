import { randomUUID } from "node:crypto";
import { link, open, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { MAX_GROUP_PAYLOAD, FRAME_HEADER, FRAME_TRAILER, sha256, type Span } from "../wire/frames.js";
import { canonicalValue } from "../station/dedupe.js";
import type { Evidence } from "../station/ingest.js";
import { fields, object, type NightPlan } from "../station/schema.js";
import type { CaptureInput, NightReview } from "./night.js";

export function canonical(value: unknown): string {
  return canonicalValue(value);
}

export interface EditionBundleMember {
  index: number;
  id: string;
  seq: number | null;
  type: string | null;
  /** Content identity: equal for the same member across group/single formats. */
  contentKey: string;
  /** Actual member byte range in the incoming file. */
  span: Span;
}

export interface EditionBundle {
  station: string;
  /** Whole group frame location on the card. */
  span: Span;
  ordinal: number;
  /** Members in their original order; reordering changes the digest. */
  members: EditionBundleMember[];
}

export interface EditionMergeDelivery {
  form: "frame" | "bundle";
  span: Span;
}

export interface EditionMerge {
  id: string;
  station: string;
  seq: number;
  contentKey: string;
  /** Distinct original byte deliveries of the same member content. */
  deliveries: EditionMergeDelivery[];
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
  /** Ordered group provenance with member content keys and byte ranges. */
  bundles: EditionBundle[];
  /** Content-identical duplicates merged across group and single deliveries. */
  merges: EditionMerge[];
  digest: string;
}

const EDITION_FIELDS = [
  "schema", "night", "planDigest", "sources", "confirmed", "deskReview",
  "scope", "exposure", "bundles", "merges", "digest",
];

function editionBundles(review: NightReview): EditionBundle[] {
  return review.bundles.map(bundle => ({
    station: bundle.station,
    span: bundle.span,
    ordinal: bundle.ordinal,
    members: bundle.members
      .filter(member => member.status === "accepted" && member.span && member.contentKey)
      .map(member => ({
        index: member.index,
        id: bundle.station + ":" + String(member.seq),
        seq: member.seq,
        type: member.type,
        contentKey: member.contentKey!,
        span: member.span!,
      })),
  }));
}

function editionMerges(review: NightReview): EditionMerge[] {
  return review.merges.map(merge => ({
    id: merge.station + ":" + merge.seq,
    station: merge.station,
    seq: merge.seq,
    contentKey: merge.contentKey,
    deliveries: merge.deliveries.map(delivery => ({ form: delivery.form, span: delivery.span })),
  }));
}

/** Build the recomputable payload without the publication readiness gate. */
export function buildEdition(plan: NightPlan, review: NightReview): Edition {
  if (review.night !== plan.night) {
    throw new Error("review night does not match the plan");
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
    bundles: editionBundles(review),
    merges: editionMerges(review),
  };
  return { ...payload, digest: sha256(canonical(payload)) };
}

export function makeEdition(plan: NightPlan, review: NightReview): Edition {
  if (review.status !== "ready") {
    throw new Error("publication requires all complete station captures for this night");
  }
  return buildEdition(plan, review);
}

export function verifyEdition(raw: unknown, plan: NightPlan, review: NightReview): {
  verified: boolean;
  reasons: string[];
} {
  const row = object(raw, "edition");
  fields(row, EDITION_FIELDS, "edition");
  const { digest, ...payload } = row;
  const reasons: string[] = [];
  if (digest !== sha256(canonical(payload))) {
    reasons.push("edition_digest");
  }
  let actual: Edition | undefined;
  try {
    actual = buildEdition(plan, review);
  } catch {
    reasons.push("recompute");
  }
  if (actual) {
    for (const key of EDITION_FIELDS.filter(key => key !== "digest")) {
      const expected = actual[key as keyof Edition];
      if (!(key in payload) || canonical(payload[key]) !== canonical(expected)) {
        reasons.push(key);
      }
    }
    if (review.status !== "ready") {
      reasons.push("status");
    }
  }
  return { verified: reasons.length === 0, reasons };
}

/** Largest physical span we may ever ask to look back at: a maximal group wire frame. */
const MAX_EVIDENCE_SPAN = 2 * (MAX_GROUP_PAYLOAD + FRAME_HEADER + FRAME_TRAILER) + 2;

export async function inspectEvidence(ref: Evidence, inputs: CaptureInput[]): Promise<string> {
  const stationInputs = inputs.filter(item => item.station === ref.station);
  const source = (ref.file ? stationInputs.find(item => item.path === ref.file) : undefined)
    ?? stationInputs[0];
  if (!source) {
    throw new Error("original capture not available for " + ref.station);
  }
  const { from, to, sha256: expected } = ref.span;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to <= from || to - from > MAX_EVIDENCE_SPAN) {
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
