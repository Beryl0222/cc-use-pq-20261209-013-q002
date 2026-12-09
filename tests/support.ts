import { frameBytes } from "../src/wire/frames.js";
import { StationCapture } from "../src/station/ingest.js";
import { parsePlan, recordKind, type CaptureRecord, type NightPlan } from "../src/station/schema.js";

export const epoch = 1_800_000_000_000;

export function plan(overrides: Partial<NightPlan> = {}): NightPlan {
  const stations = ["Pine", "Bluff", "West"].map(id => ({
    id,
    region: id === "West" ? "ridge-west" : "ridge-east",
    maxClockErrorMs: 50,
    minTrackPixels: 20,
    windows: [{ fromMs: epoch + 100, untilMs: epoch + 9999 }],
  }));
  return parsePlan({
    night: "demo-night",
    startsMs: epoch,
    endsMs: epoch + 18000,
    maxPairGapMs: 60,
    maxAngleDeg: 5,
    maxCloudPercent: 50,
    stations,
    ...overrides,
  });
}

export function open(station = "Pine"): Extract<CaptureRecord, { type:"open" }> {
  return { type: "open", station, night: "demo-night", device: "demo-cam" };
}

export function sync(seq: number, tick: number, utcMs = epoch + tick, errorMs = 4): CaptureRecord {
  return { type: "sync", seq, tick, utcMs, errorMs };
}

export function sky(
  seq: number, tick: number, endTick: number, cloud = 20, shutter: "open" | "closed" = "open",
): CaptureRecord {
  return { type: "sky", seq, tick, endTick, cloud, shutter };
}

export function streak(
  seq: number, tick: number, event = "arc", azimuth = 359, pixels = 40, elevation = 30,
): CaptureRecord {
  return { type: "streak", seq, tick, event, azimuth, elevation, pixels, magnitude: 1.4 };
}

export function close(seq: number, tick = 10000): CaptureRecord {
  return { type: "close", seq, tick };
}

export function encode(...entries: CaptureRecord[]): Buffer {
  return Buffer.concat(entries.map(record => frameBytes(recordKind[record.type], record)));
}

export function capture(station: string, bytes: Buffer, width = 11, night = plan()) {
  const stream = new StationCapture(station, night);
  for (let p = 0; p < bytes.length; p += width) {
    stream.push(bytes.subarray(p, p + width));
  }
  return stream.finish();
}

export function standard(station: string, tick = 2000, azimuth = 359): Buffer {
  return encode(
    open(station),
    sync(1, 0),
    sky(2, 0, 10000),
    streak(3, tick, "arc", azimuth),
    sync(4, 10000),
    close(5),
  );
}
