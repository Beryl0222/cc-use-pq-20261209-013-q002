import { createHash } from "node:crypto";
import { TextDecoder } from "node:util";

export const FLAG = 0x7e;
export const ESCAPE = 0x7d;
export const MAX_PAYLOAD = 4096;
export const FRAME_HEADER = 4;
export const FRAME_TRAILER = 4;
/** Frame kind 6 is the binary grouped record (multiple members in one frame). */
export const GROUP_KIND = 6;
export const GROUP_FORMAT_VERSION = 1;
/** The length field is two bytes, so a group container payload is at most 65535. */
export const MAX_GROUP_PAYLOAD = 0xffff;
export const MAX_GROUP_MEMBERS = 64;
const MAX_DECODED_BODY = FRAME_HEADER + MAX_GROUP_PAYLOAD + FRAME_TRAILER;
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
  | {
      type: "frame";
      span: Span;
      kind: number;
      value: unknown;
      /** Decoded full frame body (header + payload + CRC) for binary kinds. */
      body?: Buffer;
      /**
       * For every decoded body byte, the absolute file offset of the first raw
       * wire byte that produced it (an escaped pair starts at the ESCAPE byte).
       */
      offsets?: number[];
    }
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

export type BodyDecode =
  | { ok: true; kind: number; payload: Buffer; value: unknown }
  | { ok: false; code: FrameFault };

/** Validate a decoded frame body (version/kind/length/CRC/UTF-8/JSON). */
export function decodeFrameBody(body: Buffer): BodyDecode {
  if (body.length < FRAME_HEADER + FRAME_TRAILER) {
    return { ok: false, code: "short_frame" };
  }
  const version = body[0]!;
  const kind = body[1]!;
  if (version !== 1 || kind === 0) {
    return { ok: false, code: "unsupported_header" };
  }
  const payloadSize = body.readUInt16BE(2);
  const payloadCap = kind === GROUP_KIND ? MAX_GROUP_PAYLOAD : MAX_PAYLOAD;
  if (payloadSize > payloadCap || body.length !== FRAME_HEADER + payloadSize + FRAME_TRAILER) {
    return { ok: false, code: "length_mismatch" };
  }
  const valueEnd = FRAME_HEADER + payloadSize;
  if (crc32(body.subarray(0, valueEnd)) !== body.readUInt32BE(valueEnd)) {
    return { ok: false, code: "checksum" };
  }
  if (kind === GROUP_KIND) {
    // The group payload is a binary container; the group module parses it.
    return { ok: true, kind, payload: body.subarray(FRAME_HEADER, valueEnd), value: null };
  }
  let text: string;
  try {
    text = utf8.decode(body.subarray(FRAME_HEADER, valueEnd));
  } catch {
    return { ok: false, code: "invalid_utf8" };
  }
  try {
    return { ok: true, kind, payload: body.subarray(FRAME_HEADER, valueEnd), value: JSON.parse(text) };
  } catch {
    return { ok: false, code: "invalid_json" };
  }
}

function decodeFrame(body: Buffer, span: Span, offsets?: number[]): WireEvent {
  const decoded = decodeFrameBody(body);
  if (!decoded.ok) {
    return { type: "fault", span, code: decoded.code };
  }
  if (decoded.kind === GROUP_KIND) {
    return {
      type: "frame",
      span,
      kind: GROUP_KIND,
      value: null,
      body: Buffer.from(body),
      offsets: offsets ? offsets.slice() : [],
    };
  }
  return { type: "frame", span, kind: decoded.kind, value: decoded.value };
}

/** Build the unescaped frame body: version, kind, big-endian length, payload, CRC-32. */
export function encodeFrameBody(
  kind: number,
  payload: Buffer | Uint8Array,
  maxPayload: number = MAX_PAYLOAD,
): Buffer {
  if (!Number.isInteger(kind) || kind < 1 || kind > 255) {
    throw new RangeError("frame kind must be a nonzero byte");
  }
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  if (data.length > maxPayload) {
    throw new RangeError("frame payload is too large");
  }
  const frame = Buffer.alloc(FRAME_HEADER + data.length + FRAME_TRAILER);
  frame[0] = 1;
  frame[1] = kind;
  frame.writeUInt16BE(data.length, 2);
  data.copy(frame, FRAME_HEADER);
  frame.writeUInt32BE(crc32(frame.subarray(0, frame.length - FRAME_TRAILER)), frame.length - FRAME_TRAILER);
  return frame;
}

/** Apply the frame escaping to a body (no delimiting flags added). */
export function escapeBytes(bytes: Uint8Array): Buffer {
  const escaped: number[] = [];
  for (const byte of bytes) {
    if (byte === FLAG || byte === ESCAPE) {
      escaped.push(ESCAPE, byte ^ 0x20);
    } else {
      escaped.push(byte);
    }
  }
  return Buffer.from(escaped);
}

export function frameBytes(kind: number, json: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(json), "utf8");
  const body = encodeFrameBody(kind, payload);
  return Buffer.concat([Buffer.from([FLAG]), escapeBytes(body), Buffer.from([FLAG])]);
}

/**
 * Group container layout (all integers big-endian):
 *   u8 format version (=1), u16 member count,
 *   repeated: u16 member body length, <member frame body>
 * Each member body is a complete version/kind/length/JSON/CRC frame body of
 * kinds 1..5, so a bad member keeps its own CRC and can be named by index.
 */
export function encodeGroupContainer(memberBodies: readonly Uint8Array[]): Buffer {
  if (!Array.isArray(memberBodies) || memberBodies.length < 1 || memberBodies.length > MAX_GROUP_MEMBERS) {
    throw new RangeError("group must contain between 1 and " + MAX_GROUP_MEMBERS + " members");
  }
  const chunks: Buffer[] = [Buffer.from([GROUP_FORMAT_VERSION])];
  const count = Buffer.alloc(2);
  count.writeUInt16BE(memberBodies.length, 0);
  chunks.push(count);
  for (const member of memberBodies) {
    const body = Buffer.isBuffer(member) ? member : Buffer.from(member);
    if (body.length === 0 || body.length > MAX_GROUP_PAYLOAD) {
      throw new RangeError("group member body has an invalid length");
    }
    const length = Buffer.alloc(2);
    length.writeUInt16BE(body.length, 0);
    chunks.push(length, body);
  }
  return Buffer.concat(chunks);
}

/** Encode a kind-6 group wire frame from its decoded member frame bodies. */
export function groupFrameBytes(memberBodies: readonly Uint8Array[]): Buffer {
  const container = encodeGroupContainer(memberBodies);
  const body = encodeFrameBody(GROUP_KIND, container, MAX_GROUP_PAYLOAD);
  return Buffer.concat([Buffer.from([FLAG]), escapeBytes(body), Buffer.from([FLAG])]);
}

/** Alias kept for callers that think of the grouped encoder as `groupBytes`. */
export function groupBytes(memberBodies: readonly Uint8Array[]): Buffer {
  return groupFrameBytes(memberBodies);
}

/** A flag closes its predecessor and can open the next frame. */
export class FrameReader {
  private readonly decoded = Buffer.alloc(MAX_DECODED_BODY);
  private readonly rawOffsets: number[] = [];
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
    let decodedByte = byte;
    let encodeStart = this.offset;
    if (this.escape) {
      this.escape = false;
      if (byte !== (FLAG ^ 0x20) && byte !== (ESCAPE ^ 0x20)) {
        this.fault = "bad_escape";
        return;
      }
      decodedByte = byte ^ 0x20;
      // The encoded pair begins with the ESCAPE byte at the previous offset.
      encodeStart = this.offset - 1;
    } else if (byte === ESCAPE) {
      this.escape = true;
      return;
    }
    if (this.used >= this.decoded.length) {
      this.fault = "oversize";
      return;
    }
    this.decoded[this.used] = decodedByte;
    this.rawOffsets[this.used] = encodeStart;
    this.used++;
    if (this.used === FRAME_HEADER) {
      const kind = this.decoded[1]!;
      const declared = this.decoded.readUInt16BE(2);
      const cap = kind === GROUP_KIND ? MAX_GROUP_PAYLOAD : MAX_PAYLOAD;
      if (declared > cap) {
        this.fault = "oversize";
      }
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
        : decodeFrame(this.decoded.subarray(0, this.used), span, this.rawOffsets));
    }
    this.raw = undefined;
    this.lastFlag = this.offset;
    this.used = 0;
    this.escape = false;
    this.fault = undefined;
    this.rawOffsets.length = 0;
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
