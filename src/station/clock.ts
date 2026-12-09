import type { TimeSpan } from "./schema.js";
import { captureEntries, type Capture, type Evidence } from "./ingest.js";

export const MAX_SLOPE_DEVIATION = 0.015;
const MAX_ANCHOR_GAP_MS = 3_600_000;

export interface Anchor {
  tick: number;
  utcMs: number;
  errorMs: number;
  evidence: Evidence;
  /** All physical deliveries backing this sync anchor (merged re-sends). */
  deliveries: Evidence[];
}

export interface ClockWindow {
  left: Anchor;
  right: Anchor;
  state: "calibrated" | "contradictory" | "too_wide";
}

export interface ClockMap {
  anchors: Anchor[];
  windows: ClockWindow[];
  repeatedTicks: number[];
}

export type ClockLookup =
  | {
      status: "calibrated";
      centerMs: number;
      lowerMs: number;
      upperMs: number;
      evidence: Evidence[];
      extraEvidence?: Evidence[];
    }
  | { status: "unbounded" | "contradictory" | "too_wide"; evidence: Evidence[]; extraEvidence?: Evidence[] };

export function buildClock(capture: Capture): ClockMap {
  const groups = new Map<number, Anchor[]>();
  for (const { record, evidence, deliveries } of captureEntries(capture, "sync")) {
    const group = groups.get(record.tick) ?? [];
    group.push({
      tick: record.tick,
      utcMs: record.utcMs,
      errorMs: record.errorMs,
      evidence,
      deliveries: deliveries.map(delivery => ({
        station: delivery.station,
        span: delivery.span,
        file: delivery.file,
      })),
    });
    groups.set(record.tick, group);
  }

  const anchors: Anchor[] = [];
  const repeatedTicks: number[] = [];
  for (const group of groups.values()) {
    const first = group[0];
    const identical = group.every(anchor => anchor.utcMs === first.utcMs && anchor.errorMs === first.errorMs);
    if (identical) {
      anchors.push(first);
    } else {
      repeatedTicks.push(first.tick);
    }
  }
  const windows: ClockWindow[] = [];
  const gaps = repeatedTicks.sort((a, b) => a - b);
  let conflict = 0;
  for (let i = 1; i < anchors.length; i++) {
    const left = anchors[i - 1];
    const right = anchors[i];
    const tickDiff = right.tick - left.tick;
    const utcDiff = right.utcMs - left.utcMs;
    while (conflict < gaps.length && gaps[conflict] < left.tick) {
      conflict++;
    }
    let state: ClockWindow["state"] = "calibrated";
    if ((conflict < gaps.length && gaps[conflict] < right.tick)
        || utcDiff <= 0 || Math.abs(utcDiff / tickDiff - 1) > MAX_SLOPE_DEVIATION) {
      state = "contradictory";
    } else if (tickDiff > MAX_ANCHOR_GAP_MS) {
      state = "too_wide";
    }
    windows.push({ left, right, state });
  }
  return { anchors, windows, repeatedTicks: gaps };
}

function firstIndex<T>(rows: T[], atOrAfter: (item: T) => boolean): number {
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (atOrAfter(rows[middle])) {
      high = middle;
    } else {
      low = middle + 1;
    }
  }
  return low;
}

export function mapTick(clock: ClockMap, tick: number): ClockLookup {
  const anchor = clock.anchors[firstIndex(clock.anchors, item => item.tick >= tick)];
  if (anchor?.tick === tick) {
    return {
      status: "calibrated", centerMs: anchor.utcMs,
      lowerMs: anchor.utcMs - anchor.errorMs, upperMs: anchor.utcMs + anchor.errorMs,
      evidence: [anchor.evidence],
      extraEvidence: anchor.deliveries.slice(1),
    };
  }
  const window = clock.windows[firstIndex(clock.windows, item => item.right.tick >= tick)];
  if (!window || tick < window.left.tick) {
    return { status: "unbounded", evidence: [], extraEvidence: [] };
  }
  const { left, right, state } = window;
  const evidence = [left.evidence, right.evidence];
  const extraEvidence = [...left.deliveries.slice(1), ...right.deliveries.slice(1)];
  if (state !== "calibrated") {
    return { status: state, evidence, extraEvidence };
  }
  const ratio = (tick - left.tick) / (right.tick - left.tick);
  const centerMs = Math.round(left.utcMs + ratio * (right.utcMs - left.utcMs));
  const error = Math.ceil(left.errorMs * (1 - ratio) + right.errorMs * ratio) + 1;
  return { status: "calibrated", centerMs, lowerMs: centerMs - error, upperMs: centerMs + error, evidence, extraEvidence };
}

export function insideWindow(window: TimeSpan, lower: number, upper: number): boolean {
  return window.fromMs <= lower && upper < window.untilMs;
}
