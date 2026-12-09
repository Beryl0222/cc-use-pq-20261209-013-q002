import { readCapture, type BundleView, type Capture, type Evidence, type MergeView, type ReviewItem } from "../station/ingest.js";
import { mergeStationCaptures } from "../station/merge.js";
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
  /** Every physical reader file merged for this station (usually one). */
  files?: { bytes: number; digest: string }[];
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
  /** Grouped records with member order and per-member byte ranges. */
  bundles: BundleView[];
  /** Same-content observations merged across group/single or reader formats. */
  merges: MergeView[];
  /** Bad members and content conflicts awaiting the night desk. */
  reviewItems: ReviewItem[];
}

export function sourceSummary(capture: Capture): ManifestSource {
  return {
    station: capture.station,
    bytes: capture.bytes,
    digest: capture.digest,
    closeSeq: capture.closeSeq,
    complete: capture.complete,
    files: capture.sources,
  };
}

export function reviewNight(plan: NightPlan, captures: Capture[]): NightReview {
  const grouped = new Map<string, Capture[]>();
  for (const capture of captures) {
    if (!plan.stations.some(station => station.id === capture.station)) {
      throw new Error("unexpected capture station: " + capture.station);
    }
    const list = grouped.get(capture.station) ?? [];
    list.push(capture);
    grouped.set(capture.station, list);
  }
  const byStation = new Map<string, Capture>();
  for (const [station, parts] of grouped) {
    byStation.set(station, mergeStationCaptures(parts));
  }

  const absentStations: string[] = [];
  const screens: Screening[] = [];
  const exposures: StationExposure[] = [];
  const sources: ManifestSource[] = [];
  const diagnostics: NightReview["diagnostics"] = [];
  const bundles: BundleView[] = [];
  const merges: MergeView[] = [];
  const reviewItems: ReviewItem[] = [];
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
    bundles.push(...capture.bundles);
    merges.push(...capture.merges);
    reviewItems.push(...capture.reviewItems);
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
    bundles,
    merges,
    reviewItems,
  };
}

export async function loadNight(plan: NightPlan, inputs: CaptureInput[], chunkSize: number): Promise<NightReview> {
  if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > 1024 * 1024) {
    throw new Error("chunk size must be between one byte and one MiB");
  }
  const known = new Set(plan.stations.map(station => station.id));
  const byStation = new Map<string, CaptureInput[]>();
  for (const input of inputs) {
    if (!known.has(input.station)) {
      throw new Error("unknown capture station: " + input.station);
    }
    const list = byStation.get(input.station) ?? [];
    list.push(input);
    byStation.set(input.station, list);
  }
  const captures: Capture[] = [];
  for (const [station, stationInputs] of byStation) {
    const parts: Capture[] = [];
    for (const input of stationInputs) {
      parts.push(await readCapture(input.path, station, plan, chunkSize));
    }
    captures.push(mergeStationCaptures(parts));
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
  /** Group envelopes that contain this sighting's streak member. */
  bundles: BundleView[];
  /** Content merges that collapse this member with other deliveries. */
  merges: MergeView[];
  /** Bad-member/conflict items touching this sighting's sequence or group. */
  reviewItems: ReviewItem[];
}

function evidenceKey(ref: Evidence): string {
  return [ref.station, ref.file ?? "", ref.span.from, ref.span.to, ref.span.sha256].join("|");
}

export function explain(review: NightReview, id: string): Explanation {
  const sighting = findSighting(review, id);
  const group = review.groups.find(row => row.members.includes(id)) ?? null;
  const fallback: Evidence[] = [
    sighting.evidence.streak,
    ...sighting.evidence.sky,
    ...sighting.clock.evidence,
  ];
  const evidence = sighting.allEvidence.length > 0 ? sighting.allEvidence : fallback;
  const unique = new Map<string, Evidence>();
  for (const ref of evidence) {
    const key = evidenceKey(ref);
    if (!unique.has(key)) {
      unique.set(key, ref);
    }
  }
  const sorted = [...unique.values()].sort((a, b) =>
    a.span.from - b.span.from || a.station.localeCompare(b.station, "en"));

  const seqText = id.includes(":") ? id.slice(id.indexOf(":") + 1) : "";
  const seq = Number.isInteger(Number(seqText)) ? Number(seqText) : undefined;
  const bundles = sighting.bundle
    ? review.bundles.filter(bundle =>
      bundle.station === sighting.station && bundle.span.sha256 === sighting.bundle!.group.sha256)
    : [];
  const merges = review.merges.filter(merge =>
    merge.station === sighting.station && (seq === undefined || merge.seq === seq));
  const reviewItems = review.reviewItems.filter(item =>
    item.station === sighting.station &&
    ((seq !== undefined && item.seq === seq) ||
      (sighting.bundle !== undefined && item.group?.sha256 === sighting.bundle.group.sha256)));
  return { sighting, group, evidence: sorted, bundles, merges, reviewItems };
}
