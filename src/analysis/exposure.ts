import type { Capture } from "../station/ingest.js";
import { captureEntries } from "../station/ingest.js";
import { mapTick, type ClockMap, type ClockWindow } from "../station/clock.js";
import type { CaptureEntry, NightPlan, Station, TimeSpan } from "../station/schema.js";

type SkyRecord = Extract<CaptureEntry, { type: "sky" }>;

interface SkyPeriod {
  from: number;
  until: number;
  record: SkyRecord | null;
}

export interface StationExposure {
  station: string;
  region: string;
  status: "measured" | "incomplete";
  measures: TimeSpan[];
  exposureMs: number;
}

export interface RegionExposure {
  region: string;
  stations: string[];
  periods: { fromMs: number; untilMs: number; stations: string[] }[];
  jointMs: number;
}

interface SkyBoundary {
  tick: number;
  index: number;
  start: boolean;
}

function clearReports(period: SkyPeriod, maxCloud: number): boolean {
  return period.record !== null && period.record.shutter === "open" && period.record.cloud <= maxCloud;
}

function skyBoundaries(capture: Capture): Iterable<SkyPeriod> {
  const reports = captureEntries(capture, "sky");
  const boundaries: SkyBoundary[] = [];
  for (const [index, item] of reports.entries()) {
    boundaries.push(
      { tick: item.record.tick, index, start: true },
      { tick: item.record.endTick, index, start: false },
    );
  }
  boundaries.sort((a, b) => a.tick - b.tick);
  return (function* () {
    const active = new Map<string, { count: number; record: SkyRecord }>();
    let i = 0;
    while (i < boundaries.length) {
      const at = boundaries[i].tick;
      while (i < boundaries.length && boundaries[i].tick === at) {
        const edge = boundaries[i++];
        const record = reports[edge.index].record;
        const key = record.cloud + "/" + record.shutter;
        const group = active.get(key) ?? { count: 0, record };
        group.count += edge.start ? 1 : -1;
        if (group.count === 0) {
          active.delete(key);
        } else {
          active.set(key, group);
        }
      }
      if (i < boundaries.length && active.size > 0) {
        const only = active.size === 1 ? active.values().next().value : undefined;
        yield { from: at, until: boundaries[i].tick, record: only?.record ?? null };
      }
    }
  })();
}

function* skyTimeline(capture: Capture, maxCloud: number): Iterable<SkyPeriod> {
  let previous: SkyPeriod | undefined;
  for (const period of skyBoundaries(capture)) {
    if (!clearReports(period, maxCloud)) {
      continue;
    }
    if (previous?.until === period.from) {
      previous.until = period.until;
    } else {
      if (previous) {
        yield previous;
      }
      previous = period;
    }
  }
  if (previous) {
    yield previous;
  }
}

function safeUtc(
  clock: ClockMap, window: ClockWindow, from: number, until: number, maxErrorMs: number,
): TimeSpan | null {
  if (from >= until || window.state !== "calibrated") {
    return null;
  }
  const start = mapTick(clock, from);
  const end = mapTick(clock, until);
  if (start.status !== "calibrated" || end.status !== "calibrated") {
    return null;
  }
  // Bounding the segment by both anchors is conservative. In particular an
  // error band that grows inside a watch window can never expand eligibility.
  const envelope = Math.max(window.left.errorMs, window.right.errorMs) + 1;
  if (envelope > maxErrorMs) {
    return null;
  }
  const fromMs = start.upperMs;
  const untilMs = end.lowerMs;
  return fromMs < untilMs ? { fromMs, untilMs } : null;
}

export function union(periods: TimeSpan[]): TimeSpan[] {
  const result: TimeSpan[] = [];
  const ordered = periods.slice().sort((a, b) => a.fromMs - b.fromMs || a.untilMs - b.untilMs);
  for (const period of ordered) {
    const latest = result.at(-1);
    if (latest && period.fromMs <= latest.untilMs) {
      latest.untilMs = Math.max(latest.untilMs, period.untilMs);
    } else {
      result.push({ ...period });
    }
  }
  return result;
}

function intersect(left: TimeSpan[], right: TimeSpan[]): TimeSpan[] {
  const overlaps: TimeSpan[] = [];
  let a = 0;
  let b = 0;
  while (a < left.length && b < right.length) {
    const fromMs = Math.max(left[a].fromMs, right[b].fromMs);
    const untilMs = Math.min(left[a].untilMs, right[b].untilMs);
    if (fromMs < untilMs) {
      overlaps.push({ fromMs, untilMs });
    }
    if (left[a].untilMs < right[b].untilMs) {
      a++;
    } else {
      b++;
    }
  }
  return overlaps;
}

function duration(periods: TimeSpan[]): number {
  return periods.reduce((total, period) => total + period.untilMs - period.fromMs, 0);
}

export function exposure(capture: Capture, station: Station, plan: NightPlan, clock: ClockMap): StationExposure {
  const result: StationExposure = {
    station: station.id,
    region: station.region,
    status: capture.complete ? "measured" : "incomplete",
    measures: [],
    exposureMs: 0,
  };
  if (!capture.complete) {
    return result;
  }
  const periods: TimeSpan[] = [];
  let index = 0;
  for (const sky of skyTimeline(capture, plan.maxCloudPercent)) {
    while (index < clock.windows.length && clock.windows[index].right.tick <= sky.from) {
      index++;
    }
    for (let i = index; i < clock.windows.length; i++) {
      const band = clock.windows[i];
      if (band.left.tick >= sky.until) {
        break;
      }
      const from = Math.max(sky.from, band.left.tick);
      const until = Math.min(sky.until, band.right.tick);
      const safe = safeUtc(clock, band, from, until, station.maxClockErrorMs);
      if (safe) {
        periods.push(safe);
      }
    }
  }
  result.measures = intersect(union(periods), station.windows);
  result.exposureMs = duration(result.measures);
  return result;
}

interface StationBoundary {
  time: number;
  station: string;
  starts: boolean;
}

function regionExposure(region: string, stations: StationExposure[]): RegionExposure {
  const marks: StationBoundary[] = [];
  for (const station of stations) {
    for (const period of station.measures) {
      marks.push(
        { time: period.fromMs, station: station.station, starts: true },
        { time: period.untilMs, station: station.station, starts: false },
      );
    }
  }
  marks.sort((a, b) => a.time - b.time);
  const active = new Set<string>();
  const periods: RegionExposure["periods"] = [];
  for (let i = 0; i < marks.length;) {
    const at = marks[i].time;
    let j = i;
    while (j < marks.length && marks[j].time === at) {
      const boundary = marks[j++];
      if (boundary.starts) {
        active.add(boundary.station);
      } else {
        active.delete(boundary.station);
      }
    }
    if (active.size >= 2 && j < marks.length) {
      const names = [...active].sort();
      const last = periods.at(-1);
      if (last?.untilMs === at && names.join("/") === last.stations.join("/")) {
        last.untilMs = marks[j].time;
      } else {
        periods.push({ fromMs: at, untilMs: marks[j].time, stations: names });
      }
    }
    i = j;
  }
  return {
    region,
    stations: stations.map(station => station.station).sort(),
    periods,
    jointMs: duration(periods),
  };
}

export function jointExposure(stations: StationExposure[]): RegionExposure[] {
  const byRegion = new Map<string, StationExposure[]>();
  for (const station of stations) {
    const region = byRegion.get(station.region) ?? [];
    region.push(station);
    byRegion.set(station.region, region);
  }
  return [...byRegion.entries()].sort(([a], [b]) => a.localeCompare(b, "en"))
    .map(([region, group]) => regionExposure(region, group));
}
