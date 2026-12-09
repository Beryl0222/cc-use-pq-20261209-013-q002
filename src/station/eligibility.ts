import type { BundleRef, Capture, Entry, Evidence } from "./ingest.js";
import { captureEntries } from "./ingest.js";
import { buildClock, insideWindow, mapTick, type ClockMap, type ClockLookup } from "./clock.js";
import { contentKey } from "./dedupe.js";
import type { CaptureEntry, NightPlan, Station } from "./schema.js";

export type Disposition =
  | "eligible"
  | "incomplete_capture"
  | "unbounded"
  | "contradictory"
  | "too_wide"
  | "uncertain_clock"
  | "outside_watch"
  | "sky_unreported"
  | "sky_overlap"
  | "shutter_closed"
  | "clouded"
  | "faint_trace"
  | "event_repeat"
  | "event_conflict";

type Sky = Extract<CaptureEntry, { type: "sky" }>;
type Streak = Extract<CaptureEntry, { type: "streak" }>;

export interface Sighting {
  id: string;
  station: string;
  region: string;
  event: string;
  tick: number;
  azimuth: number;
  elevation: number;
  pixels: number;
  magnitude: number;
  clock: ClockLookup;
  state: Disposition;
  evidence: { streak: Evidence; sky: Evidence[] };
  /** Content identity of the streak record, equal across group/single formats. */
  contentKey: string;
  /** Every physical span carrying this streak (group member and re-sends). */
  streakDeliveries: Evidence[];
  /** Group envelope location when the streak was read as a bundle member. */
  bundle?: BundleRef;
  /** Complete de-duplicated evidence list for lookback and explain. */
  allEvidence: Evidence[];
}

type SkyMemo = { state: "known" | "sky_unreported" | "sky_overlap"; candidates: Entry<Sky>[] };

function signature(record: Sky): string {
  return record.cloud + "/" + record.shutter;
}

class SkyLookup {
  private entering = 0;
  private leaving = 0;
  private readonly departures: Entry<Sky>[];
  private readonly active = new Map<string, Set<Entry<Sky>>>();

  constructor(private readonly sky: Entry<Sky>[]) {
    this.departures = sky.slice().sort((a, b) => a.record.endTick - b.record.endTick);
  }

  at(tick: number): SkyMemo {
    while (this.entering < this.sky.length && this.sky[this.entering].record.tick <= tick) {
      const entry = this.sky[this.entering++];
      const key = signature(entry.record);
      const group = this.active.get(key) ?? new Set<Entry<Sky>>();
      group.add(entry);
      this.active.set(key, group);
    }
    while (this.leaving < this.departures.length && this.departures[this.leaving].record.endTick <= tick) {
      const entry = this.departures[this.leaving++];
      const key = signature(entry.record);
      const group = this.active.get(key);
      if (group?.delete(entry) && group.size === 0) {
        this.active.delete(key);
      }
    }
    const candidates: Entry<Sky>[] = [];
    for (const group of this.active.values()) {
      const chosen = group.values().next().value;
      if (chosen) {
        candidates.push(chosen);
      }
      if (candidates.length === 2) {
        break;
      }
    }
    return {
      state: candidates.length === 0 ? "sky_unreported" : candidates.length === 1 ? "known" : "sky_overlap",
      candidates,
    };
  }
}

function streakValue(record: Streak): string {
  return JSON.stringify([record.tick, record.azimuth, record.elevation, record.pixels, record.magnitude]);
}

function repeatedSightings(capture: Capture): Map<number, "event_repeat" | "event_conflict"> {
  const marks = new Map<number, "event_repeat" | "event_conflict">();
  const events = new Map<string, Entry<Streak>[]>();
  for (const entry of captureEntries(capture, "streak")) {
    const group = events.get(entry.record.event) ?? [];
    group.push(entry);
    events.set(entry.record.event, group);
  }
  for (const group of events.values()) {
    if (group.length < 2) {
      continue;
    }
    const value = streakValue(group[0].record);
    if (group.some(entry => streakValue(entry.record) !== value)) {
      for (const entry of group) {
        marks.set(entry.record.seq, "event_conflict");
      }
    } else {
      for (const entry of group.slice(1)) {
        marks.set(entry.record.seq, "event_repeat");
      }
    }
  }
  return marks;
}

function disposition(
  complete: boolean, entry: Streak, clock: ClockLookup, sky: SkyMemo,
  station: Station, plan: NightPlan, repeat?: "event_repeat" | "event_conflict",
): Disposition {
  if (repeat) {
    return repeat;
  }
  if (!complete) {
    return "incomplete_capture";
  }
  if (clock.status !== "calibrated") {
    return clock.status;
  }
  if (Math.max(clock.upperMs - clock.centerMs, clock.centerMs - clock.lowerMs) > station.maxClockErrorMs) {
    return "uncertain_clock";
  }
  if (!station.windows.some(window => insideWindow(window, clock.lowerMs, clock.upperMs))) {
    return "outside_watch";
  }
  if (sky.state !== "known") {
    return sky.state;
  }
  const measurement = sky.candidates[0].record;
  if (measurement.shutter === "closed") {
    return "shutter_closed";
  }
  if (measurement.cloud > plan.maxCloudPercent) {
    return "clouded";
  }
  return entry.pixels < station.minTrackPixels ? "faint_trace" : "eligible";
}

export interface Screening {
  station: string;
  clock: ClockMap;
  sightings: Sighting[];
}

export function screen(capture: Capture, station: Station, plan: NightPlan): Screening {
  if (capture.station !== station.id) {
    throw new Error("capture station differs from screening station");
  }
  const clock = buildClock(capture);
  const repeatBySeq = repeatedSightings(capture);
  const sky = new SkyLookup(captureEntries(capture, "sky"));
  const sightings = captureEntries(capture, "streak").map(entry => {
    const { record, evidence } = entry;
    const time = mapTick(clock, record.tick);
    const coverage = sky.at(record.tick);
    const streakDeliveries: Evidence[] = entry.deliveries.map(delivery => ({
      station: delivery.station,
      span: delivery.span,
      file: delivery.file,
    }));
    const bundle = entry.deliveries.find(delivery => delivery.bundle)?.bundle;
    const skyEvidence = coverage.candidates.map(skyEntry => skyEntry.evidence);
    const skyDeliveries: Evidence[] = coverage.candidates.flatMap(skyEntry =>
      skyEntry.deliveries.map(delivery => ({
        station: delivery.station,
        span: delivery.span,
        file: delivery.file,
      })));
    const clockExtra = time.status === "calibrated" ? (time.extraEvidence ?? []) : [];
    const allEvidence: Evidence[] = [
      ...streakDeliveries,
      ...skyDeliveries,
      ...time.evidence,
      ...clockExtra,
    ];
    return {
      id: station.id + ":" + record.seq,
      station: station.id,
      region: station.region,
      event: record.event,
      tick: record.tick,
      azimuth: record.azimuth,
      elevation: record.elevation,
      pixels: record.pixels,
      magnitude: record.magnitude,
      clock: time,
      state: disposition(capture.complete, record, time, coverage, station, plan, repeatBySeq.get(record.seq)),
      evidence: { streak: evidence, sky: skyEvidence },
      contentKey: contentKey(record),
      streakDeliveries,
      bundle,
      allEvidence,
    };
  });
  return { station: station.id, clock, sightings };
}
