import { sha256 } from "../wire/frames.js";
import { canonicalValue, contentKey } from "./dedupe.js";
import type {
  BundleView,
  Capture,
  CaptureFault,
  Delivery,
  Entry,
  MergeView,
  ReviewItem,
} from "./ingest.js";

function sameDelivery(a: Delivery, b: Delivery): boolean {
  return a.span.sha256 === b.span.sha256 && a.span.from === b.span.from && a.span.to === b.span.to;
}

/**
 * Merge several physical reader outputs for the same station and night.
 *
 * Within each file the StationCapture already merges byte-identical resends and
 * same-content/different-bytes group<->single redeliveries. This layer handles
 * the case where another reader re-sent the whole batch as separate files
 * (possibly one-by-one frames instead of groups). Content equality merges
 * qualification and evidence; same sequence with different content is
 * quarantined into review items.
 */
export function mergeStationCaptures(captures: Capture[]): Capture {
  if (captures.length === 0) {
    throw new Error("cannot merge an empty capture list");
  }
  if (captures.length === 1) {
    return captures[0]!;
  }
  const station = captures[0]!.station;
  if (captures.some(capture => capture.station !== station)) {
    throw new Error("merge requires captures for one station");
  }

  const faults: CaptureFault[] = [];
  const reviewItems: ReviewItem[] = [];
  const bundles: BundleView[] = [];
  const mergedSeqs = new Set<number>();
  const bySeq = new Map<number, Entry>();
  const conflictSeqs = new Set<number>();

  let repeats = 0;
  let bytes = 0;
  let closeSeq: number | null = null;
  let device: string | null = null;
  const digests: string[] = [];
  const sources: { bytes: number; digest: string }[] = [];

  for (const capture of captures) {
    repeats += capture.repeats;
    bytes += capture.bytes;
    digests.push(capture.digest);
    sources.push(...(capture.sources ?? [{ bytes: capture.bytes, digest: capture.digest }]));
    if (capture.closeSeq !== null) {
      closeSeq = closeSeq === null ? capture.closeSeq : Math.max(closeSeq, capture.closeSeq);
    }
    if (!device && capture.device) {
      device = capture.device;
    }
    faults.push(...capture.faults.map(fault => ({ ...fault })));
    reviewItems.push(...capture.reviewItems.map(item => ({ ...item })));
    bundles.push(...capture.bundles.map(bundle => ({
      ...bundle,
      members: bundle.members.map(member => ({ ...member, span: member.span ? { ...member.span } : null })),
      span: { ...bundle.span },
    })));

    for (const entry of capture.accepted) {
      const existing = bySeq.get(entry.record.seq);
      if (!existing) {
        bySeq.set(entry.record.seq, {
          record: entry.record,
          evidence: { ...entry.evidence },
          deliveries: entry.deliveries.map(delivery => ({ ...delivery, span: { ...delivery.span } })),
        });
        continue;
      }
      if (canonicalValue(existing.record) === canonicalValue(entry.record)) {
        mergedSeqs.add(entry.record.seq);
        for (const delivery of entry.deliveries) {
          if (!existing.deliveries.some(item => sameDelivery(item, delivery))) {
            existing.deliveries.push({ ...delivery, span: { ...delivery.span } });
          }
        }
      } else {
        conflictSeqs.add(entry.record.seq);
        faults.push({
          code: "sequence_conflict",
          seq: entry.record.seq,
          span: entry.evidence.span,
          message: "another reader returned different content for sequence " + entry.record.seq,
        });
        reviewItems.push({
          code: "content_conflict",
          station,
          seq: entry.record.seq,
          message: "cross-reader resend differs for sequence " + entry.record.seq,
          span: entry.evidence.span,
          deliveries: [...existing.deliveries, ...entry.deliveries],
        });
      }
    }
  }

  const merges: MergeView[] = [...mergedSeqs].sort((a, b) => a - b).map(seq => {
    const entry = bySeq.get(seq)!;
    return {
      station,
      seq,
      contentKey: contentKey(entry.record),
      deliveries: entry.deliveries,
    };
  });

  const accepted: Entry[] = [...bySeq.entries()]
    .filter(([seq]) => !conflictSeqs.has(seq))
    .map(([, entry]) => entry);

  return {
    station,
    device,
    bytes,
    digest: sha256(digests.join("\n")),
    closeSeq,
    complete: faults.length === 0 && closeSeq !== null,
    accepted,
    repeats,
    faults,
    bundles,
    merges,
    reviewItems,
    inputCount: captures.length,
    sources,
  };
}
