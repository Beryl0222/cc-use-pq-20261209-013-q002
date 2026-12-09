import { createHash } from "node:crypto";
import { TextDecoder } from "node:util";

export const FLAG = 0x7e;
export const ESCAPE = 0x7d;
export const MAX_PAYLOAD = 4096;
const HEADER = 4;
const TRAILER = 4;
const LIMIT = MAX_PAYLOAD + HEADER + TRAILER;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface Span {
  from: number;
  to: number;
  sha256: string;
}

export type FrameFault =
  | "outside_frame"
  | "bad_escape"
  | "oversize"
  | "truncated"
  | "short_frame"
  | "unsupported_header"
  | "length_mismatch"
  | "checksum"
  | "invalid_utf8"
  | "invalid_json";

export type WireEvent =
  | { type: "frame"; span: Span; kind: number; value: unknown }
  | { type: "fault"; span: Span; code: FrameFault };

export function sha256(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const table = Uint32Array.from({ length: 256 }, (_, byte) => {
  let value = byte;
  for (let bit = 0; bit < 8; bit++) {
    value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  }
  return value >>> 0;
});

export function crc32(bytes: Uint8Array): number {
  let value = 0xffffffff;
  for (const byte of bytes) {
    value = (value >>> 8) ^ table[(value ^ byte) & 0xff];
  }
  return (value ^ 0xffffffff) >>> 0;
}

class RawBytes {
  private readonly hash = createHash("sha256");
  private readonly buffer = Buffer.alloc(1024);
  private used = 0;

  constructor(readonly start: number) {}

  add(byte: number): void {
    this.buffer[this.used++] = byte;
    if (this.used === this.buffer.length) {
      this.hash.update(this.buffer);
      this.used = 0;
    }
  }

  seal(end: number): Span {
    this.hash.update(this.buffer.subarray(0, this.used));
    return { from: this.start, to: end, sha256: this.hash.digest("hex") };
  }
}

function decodeFrame(body: Buffer, span: Span): WireEvent {
  const fault = (code: FrameFault): WireEvent => ({ type: "fault", span, code });
  if (body.length < HEADER + TRAILER) {
    return fault("short_frame");
  }
  const version = body[0];
  const kind = body[1];
  if (version !== 1 || kind === 0) {
    return fault("unsupported_header");
  }
  const payloadSize = body.readUInt16BE(2);
  if (payloadSize > MAX_PAYLOAD || body.length !== HEADER + payloadSize + TRAILER) {
    return fault("length_mismatch");
  }
  const valueEnd = HEADER + payloadSize;
  if (crc32(body.subarray(0, valueEnd)) !== body.readUInt32BE(valueEnd)) {
    return fault("checksum");
  }
  let text: string;
  try {
    text = utf8.decode(body.subarray(HEADER, valueEnd));
  } catch {
    return fault("invalid_utf8");
  }
  try {
    return { type: "frame", span, kind, value: JSON.parse(text) };
  } catch {
    return fault("invalid_json");
  }
}

/** A flag closes its predecessor and can open the next frame. */
export class FrameReader {
  private readonly decoded = Buffer.alloc(LIMIT);
  private raw: RawBytes | undefined;
  private outside: RawBytes | undefined;
  private readonly report: (event: WireEvent) => void;
  private offset = 0;
  private used = 0;
  private escape = false;
  private fault: FrameFault | undefined;
  private lastFlag: number | undefined;
  private ended = false;

  constructor(report: (event: WireEvent) => void) {
    this.report = report;
  }

  private append(byte: number): void {
    if (this.lastFlag === undefined) {
      this.outside ??= new RawBytes(this.offset);
      this.outside.add(byte);
      return;
    }
    if (!this.raw) {
      this.raw = new RawBytes(this.lastFlag);
      this.raw.add(FLAG);
    }
    this.raw.add(byte);
    if (this.fault) {
      return;
    }
    if (this.escape) {
      this.escape = false;
      if (byte !== (FLAG ^ 0x20) && byte !== (ESCAPE ^ 0x20)) {
        this.fault = "bad_escape";
        return;
      }
      byte ^= 0x20;
    } else if (byte === ESCAPE) {
      this.escape = true;
      return;
    }
    if (this.used === LIMIT) {
      this.fault = "oversize";
      return;
    }
    this.decoded[this.used++] = byte;
    if (this.used === HEADER && this.decoded.readUInt16BE(2) > MAX_PAYLOAD) {
      this.fault = "oversize";
    }
  }

  private separator(): void {
    if (this.outside) {
      this.report({ type: "fault", span: this.outside.seal(this.offset), code: "outside_frame" });
      this.outside = undefined;
    }
    if (this.raw) {
      this.raw.add(FLAG);
      const span = this.raw.seal(this.offset + 1);
      const code = this.fault ?? (this.escape ? "bad_escape" : undefined);
      this.report(code
        ? { type: "fault", span, code }
        : decodeFrame(this.decoded.subarray(0, this.used), span));
    }
    this.raw = undefined;
    this.lastFlag = this.offset;
    this.used = 0;
    this.escape = false;
    this.fault = undefined;
  }

  push(bytes: Uint8Array): void {
    if (this.ended) {
      throw new Error("cannot append after end of capture");
    }
    for (const byte of bytes) {
      if (byte === FLAG) {
        this.separator();
      } else {
        this.append(byte);
      }
      this.offset++;
    }
  }

  finish(): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    if (this.outside) {
      this.report({ type: "fault", span: this.outside.seal(this.offset), code: "outside_frame" });
    }
    if (this.raw) {
      this.report({ type: "fault", span: this.raw.seal(this.offset), code: this.fault ?? "truncated" });
    }
  }
}

export function frameBytes(kind: number, json: unknown): Buffer {
  if (!Number.isInteger(kind) || kind < 1 || kind > 255) {
    throw new RangeError("frame kind must be a nonzero byte");
  }
  const payload = Buffer.from(JSON.stringify(json), "utf8");
  if (payload.length > MAX_PAYLOAD) {
    throw new RangeError("frame payload is too large");
  }
  const frame = Buffer.alloc(HEADER + payload.length + TRAILER);
  frame[0] = 1;
  frame[1] = kind;
  frame.writeUInt16BE(payload.length, 2);
  payload.copy(frame, HEADER);
  frame.writeUInt32BE(crc32(frame.subarray(0, frame.length - TRAILER)), frame.length - TRAILER);
  const escaped: number[] = [FLAG];
  for (const byte of frame) {
    if (byte === FLAG || byte === ESCAPE) {
      escaped.push(ESCAPE, byte ^ 0x20);
    } else {
      escaped.push(byte);
    }
  }
  escaped.push(FLAG);
  return Buffer.from(escaped);
}
