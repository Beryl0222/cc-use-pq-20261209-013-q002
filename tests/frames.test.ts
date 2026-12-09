import assert from "node:assert/strict";
import test from "node:test";
import { crc32, ESCAPE, FLAG, frameBytes, FrameReader, MAX_PAYLOAD, sha256, type WireEvent } from "../src/wire/frames.js";

function decode(bytes: Buffer, widths: number[]): WireEvent[] {
  const events: WireEvent[] = [];
  const reader = new FrameReader(value => events.push(value));
  for (let offset = 0, i = 0; offset < bytes.length; i++) {
    const until = offset + widths[i % widths.length];
    reader.push(bytes.subarray(offset, until));
    offset = until;
  }
  reader.finish();
  reader.finish();
  return events;
}

function framedPayload(payload: Buffer, options: { version?: number; kind?: number; length?: number; corrupt?: boolean } = {}) {
  const body = Buffer.alloc(payload.length + 8);
  body[0] = options.version ?? 1;
  body[1] = options.kind ?? 2;
  body.writeUInt16BE(options.length ?? payload.length, 2);
  payload.copy(body, 4);
  const crc = crc32(body.subarray(0, -4));
  body.writeUInt32BE((crc ^ (options.corrupt ? 1 : 0)) >>> 0, body.length - 4);
  const wire = [FLAG];
  for (const byte of body) {
    if (byte === FLAG || byte === ESCAPE) {
      wire.push(ESCAPE, byte ^ 0x20);
    } else {
      wire.push(byte);
    }
  }
  return Buffer.from([...wire, FLAG]);
}

test("every single split preserves UTF-8, escaped delimiters and absolute spans", () => {
  const one = frameBytes(2, { label: "北~岭}站", values: [1, 2, 3] });
  const two = frameBytes(4, { event: "a~b", score: 113.1 });
  const all = Buffer.concat([one, two]);
  const continuous = decode(all, [4096]);
  assert.equal(continuous.length, 2);
  for (let split = 1; split < all.length; split++) {
    assert.deepEqual(decode(all, [split, all.length]), continuous);
  }
  assert.deepEqual(decode(all, [1]), continuous);
  assert.deepEqual(continuous.map(item => item.span), [
    { from: 0, to: one.length, sha256: sha256(one) },
    { from: one.length, to: all.length, sha256: sha256(two) },
  ]);
  assert.equal(continuous[0].type, "frame");
  if (continuous[0].type === "frame") {
    assert.deepEqual(continuous[0].value, { label: "北~岭}站", values: [1, 2, 3] });
  }
});

test("shared separator can belong to both frames", () => {
  const one = frameBytes(1, { name: "a" });
  const two = frameBytes(2, { name: "b" });
  const all = Buffer.concat([one, two.subarray(1)]);
  const actual = decode(all, [1, 2, 3, 5]);
  assert.deepEqual(actual.map(event => event.type), ["frame", "frame"]);
  assert.deepEqual(actual[1].span, { from: one.length - 1, to: all.length, sha256: sha256(two) });
});

test("ignores repeated unused separators, and reports bytes before the first flag", () => {
  const bytes = Buffer.concat([Buffer.from([1, 2, 3, FLAG, FLAG]), frameBytes(3, {})]);
  const hit = decode(bytes, [1]);
  assert.equal(hit.length, 2);
  assert.deepEqual(hit[0], {
    type: "fault",
    code: "outside_frame",
    span: { from: 0, to: 3, sha256: sha256(Buffer.from([1, 2, 3])) },
  });
  assert.equal(hit[1].span.from, 5);
  assert.equal(hit[1].type, "frame");
});

test("CRC-32 matches the published check vector and empty input", () => {
  assert.equal(crc32(Buffer.from("123456789")), 0xcbf43926);
  assert.equal(crc32(new Uint8Array()), 0);
});

test("a bad checksum does not poison the next observation", () => {
  const damaged = framedPayload(Buffer.from("{}"), { corrupt: true });
  const valid = frameBytes(4, { observed: true });
  const all = Buffer.concat([damaged, valid]);
  const result = decode(all, [1, 7, 2]);
  assert.equal(result.length, 2);
  assert.equal(result[0].type === "fault" && result[0].code, "checksum");
  assert.equal(result[1].type === "frame" && result[1].kind, 4);
  assert.equal(result[1].span.from, damaged.length);
  assert.equal(result[1].span.sha256, sha256(valid));
});

test("wrong version and declared lengths never decode a body as an observation", () => {
  const input = Buffer.concat([
    framedPayload(Buffer.from("{}"), { version: 2 }),
    framedPayload(Buffer.from("{}"), { kind: 0 }),
    framedPayload(Buffer.from("{}"), { length: 4 }),
    framedPayload(Buffer.from("{}"), { length: MAX_PAYLOAD + 1 }),
    frameBytes(2, [1]),
  ]);
  const faults = decode(input, [7, 9]).slice(0, 4);
  assert.deepEqual(faults.map(event => event.type === "fault" && event.code), [
    "unsupported_header", "unsupported_header", "length_mismatch", "oversize",
  ]);
  assert.equal(decode(input, [7, 9]).at(-1)?.type, "frame");
});

test("distinguishes a bad escape, invalid UTF-8, unfinished JSON and EOF in an escaped frame", () => {
  const badEscape = Buffer.from([FLAG, 1, ESCAPE, 0x22, FLAG]);
  const utf = framedPayload(Buffer.from([0x22, 0xc3, 0x28, 0x22]));
  const json = framedPayload(Buffer.from('{"unfinished":'));
  const tail = Buffer.from([FLAG, 1, ESCAPE]);
  const all = Buffer.concat([badEscape, utf, json, tail]);
  assert.deepEqual(decode(all, [1]).map(event => event.type === "fault" && event.code), [
    "bad_escape", "invalid_utf8", "invalid_json", "truncated",
  ]);
  assert.equal(decode(all, [7]).at(-1)?.span.sha256, sha256(tail));
});

test("a huge span is digested with all its bytes before normal parsing resumes", () => {
  const oversized = Buffer.concat([
    Buffer.from([FLAG, 1, 2, 255, 255]),
    Buffer.alloc(12322, 99),
    Buffer.from([FLAG]),
  ]);
  const signal = frameBytes(2, { ok: 1 });
  const all = Buffer.concat([oversized, signal]);
  const result = decode(all, [511, 512, 1]);
  assert.equal(result[0].type === "fault" && result[0].code, "oversize");
  assert.equal(result[0].span.sha256, sha256(oversized));
  assert.equal(result[0].span.to, oversized.length);
  assert.equal(result[1].type, "frame");
});

test("finish is idempotent and blocks more writes", () => {
  const hits: WireEvent[] = [];
  const stream = new FrameReader(event => hits.push(event));
  stream.push(Buffer.from([FLAG, 1, 2]));
  stream.finish();
  stream.finish();
  assert.equal(hits.length, 1);
  assert.equal(hits[0].type === "fault" && hits[0].code, "truncated");
  assert.throws(() => stream.push(frameBytes(1, {})), /after end/);
});
