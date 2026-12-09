import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { FrameReader, type Span, type WireEvent } from "../wire/frames.js";
import { parseRecord, type CaptureEntry, type CaptureRecord, type NightPlan } from "./schema.js";

export interface CaptureFault {
  code: string;
  span?: Span;
  seq?: number;
  message?: string;
}

export interface Evidence {
  station: string;
  span: Span;
}

export interface Entry<T extends CaptureEntry = CaptureEntry> {
  record: T;
  evidence: Evidence;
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
  private readonly faults: CaptureFault[] = [];
  private readonly frameReader: FrameReader;
  private readonly inputHash = createHash("sha256");
  private bytes = 0;
  private eventCount = 0;
  private final: Capture | undefined;

  constructor(readonly expectedStation: string, readonly plan: NightPlan) {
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

  private open(record: Extract<CaptureRecord, { type: "open" }>, span: Span): void {
    if (this.opened) {
      this.faults.push({ code: "unexpected_open", span });
    } else if (record.station !== this.expectedStation || record.night !== this.plan.night) {
      this.faults.push({ code: "wrong_capture", span });
    } else {
      this.opened = record;
    }
  }

  private append(record: CaptureEntry, span: Span): void {
    const before = this.accepted.get(record.seq);
    if (before) {
      if (before.evidence.span.sha256 === span.sha256) {
        this.repeats++;
      } else if (!this.conflicts.has(record.seq)) {
        this.conflicts.add(record.seq);
        this.faults.push({
          code: "sequence_conflict", span, seq: record.seq,
          message: "first frame at byte " + before.evidence.span.from,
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
      evidence: { station: this.expectedStation, span },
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
    this.final = {
      station: this.expectedStation,
      device: this.opened?.device ?? null,
      accepted: [...this.accepted].flatMap(([seq, entry]) => this.conflicts.has(seq) ? [] : [entry]),
      bytes: this.bytes,
      digest: this.inputHash.digest("hex"),
      closeSeq: this.closeSeq,
      complete: this.faults.length === 0 && this.closeSeq !== null,
      repeats: this.repeats,
      faults: this.faults,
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
  const reader = new StationCapture(station, plan);
  for await (const chunk of createReadStream(path, { highWaterMark: chunkSize })) {
    reader.push(chunk as Buffer);
  }
  return reader.finish();
}
