import { readCapture, type Capture, type Evidence } from "../station/ingest.js";
import { screen, type Sighting, type Screening } from "../station/eligibility.js";
import type { NightPlan } from "../station/schema.js";
import { exposure, jointExposure, type RegionExposure, type StationExposure } from "../analysis/exposure.js";
import { reconcile, type Coincidence } from "../analysis/coincidences.js";

export interface CaptureInput {
  station: string;
  path: string;
}

export interface ManifestSource {
  station: string;
  bytes: number;
  digest: string;
  closeSeq: number | null;
  complete: boolean;
}

export interface NightReview {
  version: 1;
  night: string;
  sources: ManifestSource[];
  absentStations: string[];
  screens: Screening[];
  groups: Coincidence[];
  exposure: { stations: StationExposure[]; regions: RegionExposure[] };
  status: "ready" | "partial";
  counts: {
    eligible: number;
    held: number;
    confirmed: number;
    isolated: number;
    needsReview: number;
  };
  diagnostics: Pick<Capture, "station" | "faults" | "repeats">[];
}

export function sourceSummary(capture: Capture): ManifestSource {
  return {
    station: capture.station,
    bytes: capture.bytes,
    digest: capture.digest,
    closeSeq: capture.closeSeq,
    complete: capture.complete,
  };
}

export function reviewNight(plan: NightPlan, captures: Capture[]): NightReview {
  const byStation = new Map(captures.map(capture => [capture.station, capture]));
  if (byStation.size !== captures.length || captures.some(c => !plan.stations.some(s => s.id === c.station))) {
    throw new Error("unexpected or repeated capture station");
  }
  const absentStations: string[] = [];
  const screens: Screening[] = [];
  const exposures: StationExposure[] = [];
  const sources: ManifestSource[] = [];
  const diagnostics: NightReview["diagnostics"] = [];
  for (const station of plan.stations) {
    const capture = byStation.get(station.id);
    if (!capture) {
      absentStations.push(station.id);
      continue;
    }
    sources.push(sourceSummary(capture));
    const checked = screen(capture, station, plan);
    screens.push(checked);
    exposures.push(exposure(capture, station, plan, checked.clock));
    diagnostics.push({ station: station.id, faults: capture.faults, repeats: capture.repeats });
  }
  const sightings = screens.flatMap(report => report.sightings);
  const groups = reconcile(sightings, plan);
  const eligible = sightings.filter(entry => entry.state === "eligible").length;
  return {
    version: 1,
    night: plan.night,
    sources,
    absentStations,
    screens,
    groups,
    exposure: { stations: exposures, regions: jointExposure(exposures) },
    status: absentStations.length || sources.some(c => !c.complete) ? "partial" : "ready",
    counts: {
      eligible,
      held: sightings.length - eligible,
      confirmed: groups.filter(group => group.state === "confirmed").length,
      isolated: groups.filter(group => group.state === "isolated").length,
      needsReview: groups.filter(group => group.state === "needs_review").length,
    },
    diagnostics,
  };
}

export async function loadNight(plan: NightPlan, inputs: CaptureInput[], chunkSize: number): Promise<NightReview> {
  if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > 1024 * 1024) {
    throw new Error("chunk size must be between one byte and one MiB");
  }
  const known = new Set(plan.stations.map(station => station.id));
  const used = new Set<string>();
  const captures: Capture[] = [];
  for (const input of inputs) {
    if (!known.has(input.station) || used.has(input.station)) {
      throw new Error("unknown or duplicate source for station " + input.station);
    }
    used.add(input.station);
    captures.push(await readCapture(input.path, input.station, plan, chunkSize));
  }
  return reviewNight(plan, captures);
}

export function findSighting(review: NightReview, id: string): Sighting {
  for (const screen of review.screens) {
    const sighting = screen.sightings.find(row => row.id === id);
    if (sighting) {
      return sighting;
    }
  }
  throw new Error("sighting not found: " + id);
}

export interface Explanation {
  sighting: Sighting;
  group: Coincidence | null;
  evidence: Evidence[];
}

export function explain(review: NightReview, id: string): Explanation {
  const sighting = findSighting(review, id);
  const group = review.groups.find(row => row.members.includes(id)) ?? null;
  const evidence = [sighting.evidence.streak, ...sighting.evidence.sky, ...sighting.clock.evidence];
  const unique = new Map(evidence.map(ref => [ref.station + "/" + ref.span.from, ref]));
  return { sighting, group, evidence: [...unique.values()].sort((a, b) => a.span.from - b.span.from) };
}
