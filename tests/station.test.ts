import assert from "node:assert/strict";
import test from "node:test";
import { buildClock, mapTick } from "../src/station/clock.js";
import { screen } from "../src/station/eligibility.js";
import { parsePlan, parseRecord } from "../src/station/schema.js";
import { frameBytes, sha256 } from "../src/wire/frames.js";
import { capture, close, encode, epoch, open, plan, sky, standard, streak, sync } from "./support.js";

function pine(bytes: Buffer, night = plan()) {
  return screen(capture("Pine", bytes, 3, night), night.stations.find(s => s.id === "Pine")!, night);
}

test("plan sorts independent station windows and rejects overlapping windows", () => {
  const night = plan();
  const station = night.stations[0];
  const first = { fromMs: epoch + 10, untilMs: epoch + 20 };
  const second = { fromMs: epoch + 20, untilMs: epoch + 50 };
  const changed = parsePlan({
    ...night,
    stations: [{ ...station, windows: [second, first] }, ...night.stations.slice(1)],
  });
  assert.deepEqual(changed.stations[0].windows, [first, second]);
  assert.throws(() => parsePlan({
    ...night,
    stations: [{ ...station, windows: [{ ...first, untilMs: epoch + 22 }, second] }, ...night.stations.slice(1)],
  }), /overlapping watch windows/);
  assert.throws(() => parsePlan({ ...night, stations: [station, station] }), /repeats a station/);
});

test("wire kind must agree with a known closed record schema", () => {
  assert.throws(() => parseRecord(4, sync(1, 0)), /differs/);
  assert.throws(() => parseRecord(2, { ...sync(1, 0), extra: 1 }), /unknown fields/);
  assert.throws(() => parseRecord(3, sky(2, 0, 0)), /endTick/);
  assert.throws(() => parseRecord(4, streak(3, 17, "bad id")), /event/);
  assert.throws(() => parseRecord(4, streak(3, 17, "arc", 360)), /azimuth/);
  assert.deepEqual(parseRecord(2, sync(1, 0)), sync(1, 0));
});

test("duplicate copy leaves accepted sequence and first evidence span intact", () => {
  const header = encode(open(), sync(1, 0), sky(2, 0, 10000));
  const atom = encode(streak(3, 2000));
  const tail = encode(sync(4, 10000), close(5));
  const bytes = Buffer.concat([header, atom, atom, tail]);
  const rows = capture("Pine", bytes);
  assert.equal(rows.complete, true);
  assert.equal(rows.repeats, 1);
  assert.equal(rows.digest, sha256(bytes));
  assert.deepEqual(rows.accepted.map(row => row.record.seq), [1, 2, 3, 4, 5]);
  const ref = rows.accepted[2].evidence.span;
  assert.equal(ref.from, header.length);
  assert.equal(ref.to, header.length + atom.length);
  assert.equal(ref.sha256, sha256(atom));
});

test("sequence reused for different payload quarantines the first candidate, too", () => {
  const bytes = encode(
    open(), sync(1, 0), sky(2, 0, 10000),
    streak(3, 2000), streak(3, 2000, "other"), sync(4, 10000), close(5),
  );
  const file = capture("Pine", bytes);
  assert.equal(file.complete, false);
  assert.equal(file.repeats, 0);
  assert.equal(file.faults[0].code, "sequence_conflict");
  assert.equal(file.faults[0].seq, 3);
  assert.equal(file.accepted.some(entry => entry.record.seq === 3), false);
  assert.deepEqual(pine(bytes).sightings, []);
});

test("gap, late sequence and decreasing clock are visible without discarding later evidence", () => {
  const bytes = encode(open(), sync(1, 100), sky(3, 100, 9000), streak(2, 200),
    streak(4, 80), streak(5, 200), sync(6, 9000), close(7));
  const result = capture("Pine", bytes);
  assert.equal(result.complete, false);
  assert.deepEqual(result.faults.map(item => item.code), [
    "sequence_gap", "late_sequence", "clock_reversed", "sequence_gap",
  ]);
  assert.deepEqual(result.accepted.map(entry => entry.record.seq), [1, 3, 5, 6, 7]);
  assert.equal(pine(bytes).sightings[0].state, "incomplete_capture");
});

test("unknown capture identity, missing close and post-close extension never count as a complete station", () => {
  const wrong = capture("Pine", standard("Bluff"));
  assert.equal(wrong.device, null);
  assert.equal(wrong.complete, false);
  assert.equal(wrong.faults[0].code, "wrong_capture");
  assert.ok(wrong.faults.some(fault => fault.code === "missing_open"));
  const missing = capture("Pine", encode(open(), sync(1, 0)));
  assert.deepEqual(missing.faults, [{ code: "missing_close" }]);
  const extra = capture("Pine", Buffer.concat([standard("Pine"), encode(streak(6, 10000))]));
  assert.equal(extra.closeSeq, 5);
  assert.equal(extra.faults.at(-1)?.code, "after_close");
});

test("schema failure carries an original wire span and cannot satisfy closing sequence", () => {
  const broken = frameBytes(4, { type: "streak", seq: 2 });
  const bytes = Buffer.concat([encode(open(), sync(1, 0)), broken, encode(close(3))]);
  const result = capture("Pine", bytes);
  assert.equal(result.faults[0].code, "schema");
  assert.equal(result.faults[0].span!.sha256, sha256(broken));
  assert.equal(result.faults[1].code, "sequence_gap");
  assert.equal(result.complete, false);
});

test("clock interpolation grows its error band conservatively and retains both anchors", () => {
  const file = capture("Pine", encode(open(), sync(1, 10, epoch + 15, 2),
    streak(2, 510), sync(3, 1010, epoch + 1025, 8), close(4)));
  const clock = buildClock(file);
  const mid = mapTick(clock, 510);
  assert.equal(mid.status, "calibrated");
  if (mid.status === "calibrated") {
    assert.deepEqual([mid.centerMs, mid.lowerMs, mid.upperMs], [epoch + 520, epoch + 514, epoch + 526]);
    assert.equal(mid.evidence.length, 2);
  }
  assert.equal(mapTick(clock, 9).status, "unbounded");
  assert.equal(mapTick(clock, 1011).status, "unbounded");
  assert.equal(mapTick(clock, 10).evidence.length, 1);
});

test("competing stamps at a tick make the spanning calibration contradictory", () => {
  const file = capture("Pine", encode(open(), sync(1, 0), sync(2, 500),
    sync(3, 500, epoch + 580), sync(4, 1000), close(5)));
  const clock = buildClock(file);
  assert.deepEqual(clock.repeatedTicks, [500]);
  assert.deepEqual(clock.anchors.map(a => a.tick), [0, 1000]);
  assert.equal(mapTick(clock, 400).status, "contradictory");
  assert.equal(mapTick(clock, 500).status, "contradictory");
});

test("independently distinguishes excessive anchor gap and incompatible drifts", () => {
  const wide = buildClock(capture("Pine", encode(open(), sync(1, 0),
    sync(2, 3600001), close(3, 3600001))));
  assert.equal(mapTick(wide, 2000).status, "too_wide");
  const drift = buildClock(capture("Pine", encode(open(), sync(1, 0),
    sync(2, 3000, epoch + 3100), close(3))));
  assert.equal(mapTick(drift, 80).status, "contradictory");
});

test("clock error that overlaps a watch edge keeps a sighting off the register", () => {
  const bytes = encode(open(), sync(1, 0), sky(2, 0, 10000),
    streak(3, 101, "edge"), streak(4, 110, "fully-inside"), sync(5, 10000), close(6));
  const report = pine(bytes);
  assert.deepEqual(report.sightings.map(s => s.state), ["outside_watch", "eligible"]);
  assert.equal(report.sightings[0].clock.status, "calibrated");
});

test("a valid interpolation can still be too imprecise for the station", () => {
  const bytes = encode(open(), sync(1, 0, epoch, 90), sky(2, 0, 10000),
    streak(3, 220), sync(4, 10000, epoch + 10000, 90), close(5));
  const report = pine(bytes);
  assert.equal(report.sightings[0].state, "uncertain_clock");
  assert.equal(report.sightings[0].clock.evidence.length, 2);
});

test("weather boundary is half-open and an overlap can be unambiguous or contradictory", () => {
  const bytes = encode(open(), sync(1, 0), sky(2, 0, 2000), sky(3, 1000, 4000),
    streak(4, 1500, "identical"), sky(5, 1700, 3000, 95), streak(6, 1800, "conflict"),
    streak(7, 3000, "clear"), streak(8, 4500, "unknown"), sync(9, 10000), close(10));
  const report = pine(bytes);
  assert.deepEqual(report.sightings.map(s => s.state), ["eligible", "sky_overlap", "eligible", "sky_unreported"]);
  assert.deepEqual(report.sightings.map(s => s.evidence.sky.length), [1, 2, 1, 0]);
});

test("cloud, closed shutter and insufficient pixels produce distinct operator reasons", () => {
  const bytes = encode(open(), sync(1, 0), sky(2, 0, 2000, 90),
    streak(3, 1000, "cloud"), sky(4, 2000, 3000, 20, "closed"), streak(5, 2500, "shutter"),
    sky(6, 3000, 10000), streak(7, 6000, "tiny", 40, 19), sync(8, 10000), close(9));
  const report = pine(bytes);
  assert.deepEqual(report.sightings.map(s => s.state), ["clouded", "shutter_closed", "faint_trace"]);
});

test("matching readings with a fresh sequence are distinct from a conflicting event identifier", () => {
  const file = encode(open(), sync(1, 0), sky(2, 0, 10000), streak(3, 2000, "same"),
    streak(4, 2000, "same"), streak(5, 3000, "clash"), streak(6, 3100, "clash"),
    sync(7, 10000), close(8));
  const report = pine(file);
  assert.deepEqual(report.sightings.map(s => s.state), ["eligible", "event_repeat", "event_conflict", "event_conflict"]);
  assert.equal(capture("Pine", file).repeats, 0);
});
