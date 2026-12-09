import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { FrameReader, GROUP_KIND, type Span, type WireEvent } from "../wire/frames.js";
import { parseGroupFrame, type GroupParse } from "../wire/group.js";
import { canonicalValue, contentKey } from "./dedupe.js";
import { parseRecord, type CaptureEntry, type CaptureRecord, type NightPlan } from "./schema.js";

export interface CaptureFault {
  code: string;
  span?: Span;
  seq?: number;
  message?: string;
  /** Group context for a fault found inside a kind-6 frame. */
  groupSpan?: Span;
  memberIndex?: number;
  /** Inner wire/schema code of a bad group member. */
  reasonCode?: string;
}

export interface Evidence {
  station: string;
  span: Span;
  /** Source file path when several readers supplied files for one station. */
  file?: string;
}

export interface BundleRef {
  station: string;
  /** Span of the whole outer group frame (its position on the card). */
  group: Span;
  /** Ordinal of the group frame within this capture, zero based. */
  ordinal: number;
  /** Member order index inside the group, zero based. */
  index: number;
  memberCount: number;
}

/** One physical delivery of a record: a standalone frame or a group member. */
export interface Delivery extends Evidence {
  form: "frame" | "bundle";
  bundle?: BundleRef;
}

export interface Entry<T extends CaptureEntry = CaptureEntry> {
  record: T;
  /** First/primary evidence; kept as the canonical single Evidence shape. */
  evidence: Evidence;
  /** Every physical delivery merged into this one logical observation. */
  deliveries: Delivery[];
}

export interface BundleMemberView {
  index: number;
  kind: number | null;
  type: string | null;
  seq: number | null;
  status: "accepted" | "fault";
  /** Actual byte range of this member inside the incoming capture file. */
  span: Span | null;
  contentKey?: string;
  code?: string;
  message?: string;
}

export interface BundleView {
  ordinal: number;
  station: string;
  /** Whole group frame location, including its delimiting flags. */
  span: Span;
  format: number;
  memberCount: number;
  members: BundleMemberView[];
  /** Source file for multi-reader merges. */
  file?: string;
  containerCode?: string;
  containerMessage?: string;
}

export interface MergeView {
  station: string;
  seq: number;
  contentKey: string;
  /** All physical deliveries of the same member content, in arrival order. */
  deliveries: Delivery[];
}

export interface ReviewItem {
  code: string;
  station: string;
  message: string;
  seq?: number;
  span?: Span;
  group?: Span;
  memberIndex?: number;
  deliveries?: Delivery[];
}

export interface Capture {
  station: string;
  device: string | null;
  bytes: number;
  digest: string;
  closeSeq: number | null;
  complete: boolean;
  accepted: Entry[];
  repeats: number;
  faults: CaptureFault[];
  /** Every outer-validated group frame, with member order and byte ranges. */
  bundles: BundleView[];
  /** Same-content observations merged across formats/readers. */
  merges: MergeView[];
  /** Bad members and same-seq/different-content quarantines for the desk. */
  reviewItems: ReviewItem[];
  /** Number of physical input files merged into this capture. */
  inputCount: number;
  /** Per physical reader file: byte count and whole-file SHA-256. */
  sources: { bytes: number; digest: string }[];
}

const MAX_CAPTURE_BYTES = 128 * 1024 * 1024;
const MAX_CAPTURE_EVENTS = 100_000;

export class StationCapture {
  private opened: Extract<CaptureRecord, { type: "open" }> | undefined;
  private closeSeq: number | null = null;
  private highestSeq = 0;
  private furthestTick = 0;
  private repeats = 0;
  private readonly accepted = new Map<number, Entry>();
  private readonly conflicts = new Set<number>();
  private readonly mergedSeqs = new Set<number>();
  private readonly faults: CaptureFault[] = [];
  private readonly bundles: BundleView[] = [];
  private readonly reviewItems: ReviewItem[] = [];
  private groupOrdinal = 0;
  private readonly frameReader: FrameReader;
  private readonly inputHash = createHash("sha256");
  private bytes = 0;
  private eventCount = 0;
  private final: Capture | undefined;

  constructor(
    readonly expectedStation: string,
    readonly plan: NightPlan,
    private readonly sourcePath?: string,
  ) {
    if (!plan.stations.some(station => station.id === expectedStation)) {
      throw new Error("unknown capture station: " + expectedStation);
    }
    this.frameReader = new FrameReader(event => this.receive(event));
  }

  private receive(event: WireEvent): void {
    if (++this.eventCount > MAX_CAPTURE_EVENTS) {
      throw new Error("capture has too many records or faults");
    }
    if (event.type === "fault") {
      this.faults.push({ code: event.code, span: event.span });
      return;
    }
    if (event.kind === GROUP_KIND) {
      this.receiveGroup(event);
      return;
    }
    let record: CaptureRecord;
    try {
      record = parseRecord(event.kind, event.value);
    } catch (error) {
      this.faults.push({ code: "schema", message: (error as Error).message, span: event.span });
      return;
    }
    if (record.type === "open") {
      this.open(record, event.span);
      return;
    }
    if (!this.opened) {
      this.faults.push({ code: "missing_open", span: event.span, seq: record.seq });
      return;
    }
    this.append(record, event.span);
  }

  private receiveGroup(event: Extract<WireEvent, { type: "frame" }>): void {
    if (!event.body) {
      this.faults.push({ code: "group_container", span: event.span, message: "group frame has no decoded body" });
      return;
    }
    const parsed: GroupParse = parseGroupFrame(event.body, event.offsets ?? []);
    const ordinal = this.groupOrdinal++;
    const view: BundleView = {
      ordinal,
      station: this.expectedStation,
      span: event.span,
      format: parsed.format,
      memberCount: parsed.members.length,
      members: [],
      file: this.sourcePath,
    };
    this.bundles.push(view);

    if (parsed.containerCode) {
      view.containerCode = parsed.containerCode;
      view.containerMessage = parsed.containerMessage;
      this.faults.push({
        code: "group_container", span: event.span,
        message: "group #" + ordinal + ": " + (parsed.containerMessage ?? parsed.containerCode),
        groupSpan: event.span,
      });
      this.reviewItems.push({
        code: "group_container", station: this.expectedStation,
        message: parsed.containerMessage ?? parsed.containerCode, span: event.span, group: event.span,
      });
      return;
    }

    for (const member of parsed.members) {
      const memberView: BundleMemberView = {
        index: member.index,
        kind: member.kind,
        type: member.record?.type ?? null,
        seq: member.record && member.record.type !== "open" ? member.record.seq : null,
        status: member.status === "ok" ? "accepted" : "fault",
        span: member.span,
        contentKey: member.contentKey,
        code: member.code,
        message: member.message,
      };
      view.members.push(memberView);

      if (member.status === "fault" || !member.record || !member.span) {
        const code = member.code ?? "group_member";
        this.faults.push({
          code: "group_member",
          reasonCode: code,
          span: member.span ?? event.span,
          seq: memberView.seq ?? undefined,
          groupSpan: event.span,
          memberIndex: member.index,
          message: "group #" + ordinal + " member #" + member.index +
            " is invalid (" + code + (member.message ? ": " + member.message : "") + ")",
        });
        this.reviewItems.push({
          code: "group_member", station: this.expectedStation,
          message: member.message ?? code,
          seq: memberView.seq ?? undefined,
          span: member.span ?? event.span,
          group: event.span, memberIndex: member.index,
        });
        continue;
      }

      const record = member.record;
      const bundle: BundleRef = {
        station: this.expectedStation,
        group: event.span,
        ordinal,
        index: member.index,
        memberCount: parsed.members.length,
      };
      const delivery: Delivery = {
        station: this.expectedStation,
        span: member.span,
        file: this.sourcePath,
        form: "bundle",
        bundle,
      };
      if (record.type === "open") {
        this.open(record, member.span, delivery);
        continue;
      }
      if (!this.opened) {
        this.faults.push({ code: "missing_open", span: member.span, seq: record.seq, groupSpan: event.span, memberIndex: member.index });
        continue;
      }
      this.append(record, member.span, delivery);
    }
  }

  private open(
    record: Extract<CaptureRecord, { type: "open" }>,
    span: Span,
    delivery?: Delivery,
  ): void {
    void delivery;
    if (this.opened) {
      this.faults.push({ code: "unexpected_open", span });
    } else if (record.station !== this.expectedStation || record.night !== this.plan.night) {
      this.faults.push({ code: "wrong_capture", span });
    } else {
      this.opened = record;
    }
  }

  private makeDelivery(span: Span, delivery?: Delivery): Delivery {
    return delivery ?? { station: this.expectedStation, span, file: this.sourcePath, form: "frame" };
  }

  private append(record: CaptureEntry, span: Span, delivery?: Delivery): void {
    const incoming = this.makeDelivery(span, delivery);
    const before = this.accepted.get(record.seq);
    if (before) {
      const sameBytes = before.evidence.span.sha256 === span.sha256;
      const sameContent = canonicalValue(before.record) === canonicalValue(record);
      if (sameBytes) {
        // Byte-identical resend of the exact same frame: count once.
        this.repeats++;
        return;
      }
      if (sameContent) {
        // Same member content carried by different bytes/format (group member vs
        // standalone frame, or another reader's re-send): merge qualification
        // and every piece of evidence instead of creating a new observation.
        this.mergedSeqs.add(record.seq);
        if (!before.deliveries.some(item => item.span.sha256 === span.sha256 && item.span.from === span.from)) {
          before.deliveries.push(incoming);
        }
        return;
      }
      // Same sequence slot but different content: quarantine the sequence so it
      // stays in pending review and never joins computation.
      if (!this.conflicts.has(record.seq)) {
        this.conflicts.add(record.seq);
        this.faults.push({
          code: "sequence_conflict", span, seq: record.seq,
          message: "first delivery at byte " + before.evidence.span.from,
        });
        this.reviewItems.push({
          code: "content_conflict", station: this.expectedStation, seq: record.seq,
          message: "sequence " + record.seq + " was re-sent with different content",
          span,
          deliveries: [...before.deliveries, incoming],
        });
      }
      return;
    }
    if (this.closeSeq !== null) {
      this.faults.push({ code: "after_close", span, seq: record.seq });
      return;
    }
    if (record.seq <= this.highestSeq) {
      this.faults.push({ code: "late_sequence", span, seq: record.seq });
      return;
    }
    if (record.tick < this.furthestTick) {
      this.faults.push({ code: "clock_reversed", span, seq: record.seq });
      return;
    }
    if (record.seq !== this.highestSeq + 1) {
      this.faults.push({
        code: "sequence_gap", span, seq: record.seq,
        message: "expected " + (this.highestSeq + 1),
      });
    }
    this.highestSeq = record.seq;
    this.furthestTick = record.tick;
    if (record.type === "close") {
      this.closeSeq = record.seq;
    }
    this.accepted.set(record.seq, {
      record,
      evidence: { station: this.expectedStation, span, file: this.sourcePath },
      deliveries: [incoming],
    });
  }

  push(bytes: Uint8Array): void {
    if (this.final) {
      throw new Error("capture already closed");
    }
    if (this.bytes + bytes.byteLength > MAX_CAPTURE_BYTES) {
      throw new Error("capture exceeds the input size limit");
    }
    this.bytes += bytes.byteLength;
    this.inputHash.update(bytes);
    this.frameReader.push(bytes);
  }

  finish(): Capture {
    if (this.final) {
      return this.final;
    }
    this.frameReader.finish();
    if (!this.opened || this.closeSeq === null) {
      this.faults.push({ code: this.opened ? "missing_close" : "no_header" });
    }
    const merges: MergeView[] = [...this.mergedSeqs].sort((a, b) => a - b).map(seq => {
      const entry = this.accepted.get(seq)!;
      return {
        station: this.expectedStation,
        seq,
        contentKey: contentKey(entry.record),
        deliveries: entry.deliveries,
      };
    });
    const digest = this.inputHash.digest("hex");
    this.final = {
      station: this.expectedStation,
      device: this.opened?.device ?? null,
      accepted: [...this.accepted].flatMap(([seq, entry]) => this.conflicts.has(seq) ? [] : [entry]),
      bytes: this.bytes,
      digest,
      closeSeq: this.closeSeq,
      complete: this.faults.length === 0 && this.closeSeq !== null,
      repeats: this.repeats,
      faults: this.faults,
      bundles: this.bundles,
      merges,
      reviewItems: this.reviewItems,
      inputCount: 1,
      sources: [{ bytes: this.bytes, digest }],
    };
    return this.final;
  }
}

export function captureEntries<K extends CaptureEntry["type"]>(
  capture: Capture, type: K,
): Entry<Extract<CaptureEntry, { type: K }>>[] {
  return capture.accepted.filter(
    (entry): entry is Entry<Extract<CaptureEntry, { type: K }>> => entry.record.type === type,
  );
}

export async function readCapture(
  path: string, station: string, plan: NightPlan, chunkSize: number,
): Promise<Capture> {
  const reader = new StationCapture(station, plan, path);
  for await (const chunk of createReadStream(path, { highWaterMark: chunkSize })) {
    reader.push(chunk as Buffer);
  }
  return reader.finish();
}
