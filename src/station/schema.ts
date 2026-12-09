export interface Station {
  id: string;
  region: string;
  maxClockErrorMs: number;
  minTrackPixels: number;
  windows: TimeSpan[];
}

export interface TimeSpan {
  fromMs: number;
  untilMs: number;
}

export interface NightPlan {
  night: string;
  startsMs: number;
  endsMs: number;
  maxPairGapMs: number;
  maxAngleDeg: number;
  maxCloudPercent: number;
  stations: Station[];
}

export type CaptureRecord =
  | { type: "open"; station: string; night: string; device: string }
  | { type: "sync"; seq: number; tick: number; utcMs: number; errorMs: number }
  | { type: "sky"; seq: number; tick: number; endTick: number; cloud: number; shutter: "open" | "closed" }
  | { type: "streak"; seq: number; tick: number; event: string; azimuth: number; elevation: number; pixels: number; magnitude: number }
  | { type: "close"; seq: number; tick: number };

export type CaptureEntry = Exclude<CaptureRecord, { type: "open" }>;

export function object(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(field + " must be an object");
  }
  return value as Record<string, unknown>;
}

export function fields(row: Record<string, unknown>, names: readonly string[], field: string): void {
  const unknownFields = Object.keys(row).filter(key => !names.includes(key));
  if (unknownFields.length) {
    throw new Error(field + " has unknown fields: " + unknownFields.sort().join(", "));
  }
}

export function finite(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(name + " outside expected range");
  }
  return value;
}

export function integer(value: unknown, name: string, min: number, max: number): number {
  const n = finite(value, name, min, max);
  if (!Number.isSafeInteger(n)) {
    throw new Error(name + " must be an integer");
  }
  return n;
}

export function label(value: unknown, name: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,47}$/.test(value)) {
    throw new Error(name + " must be a short identifier");
  }
  return value;
}

function oneOf<T extends string>(value: unknown, choices: readonly T[], field: string): T {
  const selected = choices.find(choice => choice === value);
  if (selected === undefined) {
    throw new Error(field + " is unsupported");
  }
  return selected;
}

const EPOCH_END = 4_102_444_800_000;
const MAX_TICK = 86_400_000;
const MAX_STATIONS = 96;

function period(value: unknown, bounds: TimeSpan): TimeSpan {
  const row = object(value, "window");
  fields(row, ["fromMs", "untilMs"], "window");
  const fromMs = integer(row.fromMs, "fromMs", bounds.fromMs, bounds.untilMs - 1);
  const untilMs = integer(row.untilMs, "untilMs", fromMs + 1, bounds.untilMs);
  return { fromMs, untilMs };
}

function parseStation(value: unknown, bounds: TimeSpan): Station {
  const row = object(value, "station");
  fields(row, ["id", "region", "maxClockErrorMs", "minTrackPixels", "windows"], "station");
  if (!Array.isArray(row.windows) || row.windows.length === 0 || row.windows.length > 100) {
    throw new Error("station requires between one and one hundred watch windows");
  }
  const windows = row.windows.map(window => period(window, bounds)).sort((a, b) => a.fromMs - b.fromMs);
  for (let i = 1; i < windows.length; i++) {
    if (windows[i].fromMs < windows[i - 1].untilMs) {
      throw new Error("overlapping watch windows at " + row.id);
    }
  }
  return {
    id: label(row.id, "station id"),
    region: label(row.region, "station region"),
    maxClockErrorMs: integer(row.maxClockErrorMs, "maxClockErrorMs", 1, 1000),
    minTrackPixels: integer(row.minTrackPixels, "minTrackPixels", 1, 10000),
    windows,
  };
}

export function parsePlan(value: unknown): NightPlan {
  const row = object(value, "night plan");
  fields(row, ["night", "startsMs", "endsMs", "maxPairGapMs", "maxAngleDeg", "maxCloudPercent", "stations"], "night plan");
  const startsMs = integer(row.startsMs, "startsMs", 0, EPOCH_END - 1);
  const endsMs = integer(row.endsMs, "endsMs", startsMs + 1, Math.min(startsMs + MAX_TICK, EPOCH_END));
  if (!Array.isArray(row.stations) || row.stations.length < 2 || row.stations.length > MAX_STATIONS) {
    throw new Error("night plan requires between two and ninety-six stations");
  }
  const stations = row.stations.map(value => parseStation(value, { fromMs: startsMs, untilMs: endsMs }));
  stations.sort((a, b) => a.id.localeCompare(b.id, "en"));
  if (new Set(stations.map(station => station.id)).size !== stations.length) {
    throw new Error("night plan repeats a station id");
  }
  return {
    night: label(row.night, "night"),
    startsMs,
    endsMs,
    maxPairGapMs: integer(row.maxPairGapMs, "maxPairGapMs", 1, 5000),
    maxAngleDeg: finite(row.maxAngleDeg, "maxAngleDeg", 1, 90),
    maxCloudPercent: integer(row.maxCloudPercent, "maxCloudPercent", 0, 100),
    stations,
  };
}

const recordKind = { open: 1, sync: 2, sky: 3, streak: 4, close: 5 } as const;
export { recordKind };

export function parseRecord(kind: number, value: unknown): CaptureRecord {
  const row = object(value, "record");
  const type = oneOf(row.type, ["open", "sync", "sky", "streak", "close"], "record type");
  if (recordKind[type] !== kind) {
    throw new Error("frame kind differs from record type");
  }
  if (type === "open") {
    fields(row, ["type", "station", "night", "device"], type);
    return {
      type,
      station: label(row.station, "station"),
      night: label(row.night, "night"),
      device: label(row.device, "device"),
    };
  }
  const seq = integer(row.seq, "sequence", 1, 10_000_000);
  const tick = integer(row.tick, "tick", 0, MAX_TICK);
  switch (type) {
    case "sync":
      fields(row, ["type", "seq", "tick", "utcMs", "errorMs"], type);
      return {
        type, seq, tick,
        utcMs: integer(row.utcMs, "utcMs", 0, EPOCH_END),
        errorMs: integer(row.errorMs, "errorMs", 0, 60_000),
      };
    case "sky":
      fields(row, ["type", "seq", "tick", "endTick", "cloud", "shutter"], type);
      return {
        type, seq, tick,
        endTick: integer(row.endTick, "endTick", tick + 1, MAX_TICK),
        cloud: integer(row.cloud, "cloud", 0, 100),
        shutter: oneOf<"open" | "closed">(row.shutter, ["open", "closed"], "shutter"),
      };
    case "streak":
      fields(row, ["type", "seq", "tick", "event", "azimuth", "elevation", "pixels", "magnitude"], type);
      return {
        type, seq, tick,
        event: label(row.event, "event"),
        azimuth: finite(row.azimuth, "azimuth", 0, 359.999),
        elevation: finite(row.elevation, "elevation", -10, 90),
        pixels: integer(row.pixels, "pixels", 1, 100_000),
        magnitude: finite(row.magnitude, "magnitude", -40, 40),
      };
    case "close":
      fields(row, ["type", "seq", "tick"], type);
      return { type, seq, tick };
  }
}
