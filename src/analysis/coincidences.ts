import { sha256 } from "../wire/frames.js";
import type { ClockLookup } from "../station/clock.js";
import type { Sighting } from "../station/eligibility.js";
import type { NightPlan } from "../station/schema.js";

export type Eligible = Sighting & { clock: Extract<ClockLookup, { status: "calibrated" }> };

export interface CandidateLink {
  left: string;
  right: string;
  centerGapMs: number;
  upperGapMs: number;
  angleDeg: number;
  certainty: "within_limits" | "time_uncertain";
}

export interface Coincidence {
  id: string;
  state: "confirmed" | "isolated" | "needs_review";
  reason: "coincident" | "single_station" | "competing_sightings" | "incomplete_links" | "uncertain_links";
  members: string[];
  stations: string[];
  fromMs: number;
  throughMs: number;
  links: CandidateLink[];
}

const DEGREES = 180 / Math.PI;
const MAX_WINDOW_PAIRS = 1_000_000;

export function positionAngle(a: Sighting, b: Sighting): number {
  const aEl = a.elevation / DEGREES;
  const bEl = b.elevation / DEGREES;
  const azDiff = (a.azimuth - b.azimuth) / DEGREES;
  const elDiff = aEl - bEl;
  const haversine = Math.sin(elDiff / 2) ** 2
    + Math.cos(aEl) * Math.cos(bEl) * Math.sin(azDiff / 2) ** 2;
  return 2 * Math.asin(Math.sqrt(Math.max(0, Math.min(1, haversine)))) * DEGREES;
}

function link(a: Eligible, b: Eligible, plan: NightPlan): CandidateLink | undefined {
  if (a.station === b.station || a.region !== b.region) {
    return;
  }
  const lowGap = Math.max(a.clock.lowerMs - b.clock.upperMs, b.clock.lowerMs - a.clock.upperMs, 0);
  const angle = positionAngle(a, b);
  if (lowGap > plan.maxPairGapMs || angle > plan.maxAngleDeg) {
    return;
  }
  const upperGapMs = Math.max(
    Math.abs(a.clock.lowerMs - b.clock.upperMs),
    Math.abs(a.clock.upperMs - b.clock.lowerMs),
  );
  const [left, right] = [a.id, b.id].sort();
  return {
    left,
    right,
    centerGapMs: Math.abs(a.clock.centerMs - b.clock.centerMs),
    upperGapMs,
    angleDeg: Number(angle.toFixed(6)),
    certainty: upperGapMs > plan.maxPairGapMs ? "time_uncertain" : "within_limits",
  };
}

class Groups {
  private readonly parents: number[];
  private readonly sizes: number[];

  constructor(size: number) {
    this.parents = Array.from({ length: size }, (_, index) => index);
    this.sizes = Array(size).fill(1);
  }

  root(index: number): number {
    while (this.parents[index] !== index) {
      this.parents[index] = this.parents[this.parents[index]];
      index = this.parents[index];
    }
    return index;
  }

  join(first: number, second: number): void {
    let a = this.root(first);
    let b = this.root(second);
    if (a === b) {
      return;
    }
    if (this.sizes[a] < this.sizes[b]) {
      [a, b] = [b, a];
    }
    this.parents[b] = a;
    this.sizes[a] += this.sizes[b];
  }
}

function state(members: Eligible[], stations: string[], links: CandidateLink[]): {
  state: Coincidence["state"];
  reason: Coincidence["reason"];
} {
  if (members.length <= 1) {
    return { state: "isolated", reason: "single_station" };
  }
  if (stations.length < members.length) {
    return { state: "needs_review", reason: "competing_sightings" };
  }
  if (links.length !== members.length * (members.length - 1) / 2) {
    return { state: "needs_review", reason: "incomplete_links" };
  }
  if (links.some(edge => edge.certainty === "time_uncertain")) {
    return { state: "needs_review", reason: "uncertain_links" };
  }
  return { state: "confirmed", reason: "coincident" };
}

function buildGroup(members: Eligible[], edges: CandidateLink[]): Coincidence {
  const ids = members.map(member => member.id).sort();
  const stations = [...new Set(members.map(member => member.station))].sort();
  const ordered = edges.sort((a, b) => a.left.localeCompare(b.left, "en") || a.right.localeCompare(b.right, "en"));
  const fromMs = members.reduce((min, item) => Math.min(min, item.clock.lowerMs), Infinity);
  const throughMs = members.reduce((max, item) => Math.max(max, item.clock.upperMs), -Infinity);
  return {
    id: "sky-" + sha256(JSON.stringify(ids)).slice(0, 20),
    ...state(members, stations, ordered),
    members: ids,
    stations,
    fromMs,
    throughMs,
    links: ordered,
  };
}

export function reconcile(sightings: Sighting[], plan: NightPlan): Coincidence[] {
  const eligible = sightings.filter((s): s is Eligible => s.state === "eligible" && s.clock.status === "calibrated");
  eligible.sort((a, b) => a.clock.lowerMs - b.clock.lowerMs || a.id.localeCompare(b.id, "en"));

  const groups = new Groups(eligible.length);
  const links: { index: number; value: CandidateLink }[] = [];
  let inspected = 0;
  for (const [i, entry] of eligible.entries()) {
    for (let j = i + 1; j < eligible.length; j++) {
      const other = eligible[j];
      if (other.clock.lowerMs > entry.clock.upperMs + plan.maxPairGapMs) {
        break;
      }
      if (++inspected > MAX_WINDOW_PAIRS) {
        throw new Error("observation density exceeds the review limit");
      }
      const candidate = link(entry, other, plan);
      if (candidate) {
        groups.join(i, j);
        links.push({ index: i, value: candidate });
      }
    }
  }

  const byRoot = new Map<number, { members: Eligible[]; links: CandidateLink[] }>();
  for (const [i, entry] of eligible.entries()) {
    const root = groups.root(i);
    const group = byRoot.get(root) ?? { members: [], links: [] };
    group.members.push(entry);
    byRoot.set(root, group);
  }
  for (const edge of links) {
    const root = groups.root(edge.index);
    byRoot.get(root)!.links.push(edge.value);
  }
  return [...byRoot.values()]
    .map(group => buildGroup(group.members, group.links))
    .sort((a, b) => a.fromMs - b.fromMs || a.id.localeCompare(b.id, "en"));
}
