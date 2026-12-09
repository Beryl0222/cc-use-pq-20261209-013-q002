import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { jointExposure, union } from "../src/analysis/exposure.js";
import { explain, loadNight, reviewNight } from "../src/ledger/night.js";
import { canonical, inspectEvidence, makeEdition, verifyEdition, writeNew } from "../src/ledger/issue.js";
import { capture, close, encode, epoch, open, plan, sky, standard, streak, sync } from "./support.js";

test("direction across north and calibrated time agree across two stations", () => {
  const a = capture("Pine", standard("Pine", 2000, 359));
  const b = capture("Bluff", standard("Bluff", 2012, 1));
  const west = capture("West", standard("West", 2001, 359));
  const review = reviewNight(plan(), [west, b, a]);
  assert.equal(review.status, "ready");
  assert.deepEqual(review.counts, { eligible: 3, held: 0, confirmed: 1, isolated: 1, needsReview: 0 });
  const joint = review.groups.find(row => row.state === "confirmed")!;
  assert.deepEqual(joint.members, ["Bluff:3", "Pine:3"]);
  assert.equal(joint.links[0].centerGapMs, 12);
  assert.ok(joint.links[0].angleDeg < 2);
  assert.equal(review.groups.find(row => row.state === "isolated")!.members[0], "West:3");
  assert.deepEqual(review, reviewNight(plan(), [a, b, west]));
});

test("do not choose between two viable observations from the same station", () => {
  const a = capture("Pine", encode(open(), sync(1, 0), sky(2, 0, 10000),
    streak(3, 2000, "first"), streak(4, 2020, "second"), sync(5, 10000), close(6)));
  const b = capture("Bluff", standard("Bluff", 2010, 1));
  const report = reviewNight(plan(), [a, b]);
  const [group] = report.groups;
  assert.equal(group.state, "needs_review");
  assert.equal(group.reason, "competing_sightings");
  assert.deepEqual(group.members, ["Bluff:3", "Pine:3", "Pine:4"]);
  assert.equal(group.links.length, 2);
  assert.equal(report.counts.confirmed, 0);
});

test("overlapping uncertainties cannot become definite time matches", () => {
  const a = capture("Pine", standard("Pine", 2000));
  const b = capture("Bluff", standard("Bluff", 2058));
  const maybe = reviewNight(plan(), [a, b]).groups[0];
  assert.equal(maybe.links[0].certainty, "time_uncertain");
  assert.equal(maybe.reason, "uncertain_links");
  const outside = capture("Bluff", standard("Bluff", 2080));
  const farApart = reviewNight(plan(), [a, outside]);
  assert.equal(farApart.counts.isolated, 2);
  assert.equal(farApart.counts.needsReview, 0);
});

test("transitive links without a third direct match remain under review", () => {
  const base = plan();
  const all = plan({ stations: base.stations.map(s => ({ ...s, region: "east" })) });
  const captures = [
    capture("Pine", standard("Pine", 2000), 1, all),
    capture("Bluff", standard("Bluff", 2045), 2, all),
    capture("West", standard("West", 2090), 3, all),
  ];
  const report = reviewNight(all, captures);
  assert.equal(report.groups.length, 1);
  assert.equal(report.groups[0].links.length, 2);
  assert.equal(report.groups[0].reason, "incomplete_links");
});

test("refuse an issue when a station is absent or has a damaged final record", () => {
  const night = plan();
  const a = capture("Pine", standard("Pine"));
  const b = capture("Bluff", standard("Bluff"));
  const missing = reviewNight(night, [a, b]);
  assert.deepEqual(missing.absentStations, ["West"]);
  assert.throws(() => makeEdition(night, missing), /all complete/);
  const uncertain = reviewNight(night, [a, b, capture("West", standard("West").subarray(0, -3))]);
  assert.deepEqual(uncertain.absentStations, []);
  assert.equal(uncertain.sources.find(row => row.station === "West")!.complete, false);
  assert.equal(uncertain.screens.find(row => row.station === "West")!.sightings[0].state, "incomplete_capture");
  assert.throws(() => makeEdition(night, uncertain), /all complete/);
});

test("regional joint exposure counts overlapping coverage once and respects exact touching", () => {
  const stats = jointExposure([
    { station: "A", region: "ridge", status: "measured", exposureMs: 10, measures: [{ fromMs: 0, untilMs: 10 }] },
    { station: "B", region: "ridge", status: "measured", exposureMs: 10, measures: [{ fromMs: 2, untilMs: 12 }] },
    { station: "C", region: "ridge", status: "measured", exposureMs: 9, measures: [{ fromMs: 5, untilMs: 14 }] },
    { station: "D", region: "sea", status: "measured", exposureMs: 20, measures: [{ fromMs: 0, untilMs: 20 }] },
  ]);
  assert.deepEqual(stats[0].periods, [
    { fromMs: 2, untilMs: 5, stations: ["A", "B"] },
    { fromMs: 5, untilMs: 10, stations: ["A", "B", "C"] },
    { fromMs: 10, untilMs: 12, stations: ["B", "C"] },
  ]);
  assert.equal(stats[0].jointMs, 10);
  assert.equal(stats[1].jointMs, 0);
  const inputs = [{ fromMs: 4, untilMs: 6 }, { fromMs: 0, untilMs: 4 }, { fromMs: 10, untilMs: 11 }];
  assert.deepEqual(union(inputs), [{ fromMs: 0, untilMs: 6 }, { fromMs: 10, untilMs: 11 }]);
  assert.deepEqual(inputs[1], { fromMs: 0, untilMs: 4 });
});

test("contradictory conditions remove only the overlap from licensed coverage", () => {
  const bytes = encode(open(), sync(1, 0), sky(2, 0, 10000),
    sky(3, 2000, 3000, 99), streak(4, 2500), sync(5, 10000), close(6));
  const report = reviewNight(plan(), [capture("Pine", bytes)]);
  const coverage = report.exposure.stations[0];
  assert.equal(report.screens[0].sightings[0].state, "sky_overlap");
  assert.deepEqual(coverage.measures, [
    { fromMs: epoch + 100, untilMs: epoch + 1995 },
    { fromMs: epoch + 3005, untilMs: epoch + 9996 },
  ]);
  assert.equal(coverage.exposureMs, 8886);
});

test("overlapping clear reports do not invent gaps when watch coverage is continuous", () => {
  const bytes = encode(open(), sync(1, 0), sky(2, 0, 10000),
    sky(3, 2000, 3000), streak(4, 2500), sync(5, 10000), close(6));
  const report = reviewNight(plan(), [capture("Pine", bytes)]);
  assert.equal(report.screens[0].sightings[0].state, "eligible");
  assert.deepEqual(report.exposure.stations[0].measures, [
    { fromMs: epoch + 100, untilMs: epoch + 9996 },
  ]);
});

test("canonical editions remain tied to raw inputs and recomputed group membership", () => {
  const night = plan();
  const pine = standard("Pine");
  const b = capture("Bluff", standard("Bluff", 2013, 1));
  const west = capture("West", standard("West"));
  const review = reviewNight(night, [capture("Pine", pine), b, west]);
  const edition = makeEdition(night, review);
  assert.deepEqual(verifyEdition(edition, night, review), { verified: true, reasons: [] });
  const changed = reviewNight(night, [capture("Pine", standard("Pine", 2999)), b, west]);
  const result = verifyEdition(edition, night, changed);
  assert.equal(result.verified, false);
  assert.ok(result.reasons.includes("confirmed"));
  assert.ok(result.reasons.includes("sources"));
  assert.ok(verifyEdition({ ...edition, digest: "0" }, night, review).reasons.includes("edition_digest"));
  assert.equal(canonical({ zip: 2, a: [2, true] }), '{"a":[2,true],"zip":2}');
});

test("explanations bind original frames by source and byte hash", async () => {
  const directory = await mkdtemp(join(tmpdir(), "streak-evidence-"));
  try {
    const bytes = standard("Pine");
    const path = join(directory, "pine.wire");
    await writeFile(path, bytes);
    const sources = [{ station: "Pine", path }];
    const review = await loadNight(plan(), sources, 1);
    const why = explain(review, "Pine:3");
    assert.equal(why.group?.state, "isolated");
    assert.equal(why.evidence.length, 4);
    const ref = why.sighting.evidence.streak;
    assert.equal(await inspectEvidence(ref, sources), bytes.subarray(ref.span.from, ref.span.to).toString("hex"));
    assert.throws(() => explain(review, "Pine:17"), /not found/);
    await writeFile(path, Buffer.alloc(bytes.length, 32));
    await assert.rejects(inspectEvidence(ref, sources), /no longer match/);
    await assert.rejects(inspectEvidence(ref, [{ ...sources[0], station: "Bluff" }]), /not available/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("output paths are published once even when two operators race", async () => {
  const directory = await mkdtemp(join(tmpdir(), "streak-publish-"));
  try {
    const outfile = join(directory, "edition.json");
    const results = await Promise.allSettled([writeNew(outfile, "first"), writeNew(outfile, "second")]);
    assert.equal(results.filter(row => row.status === "fulfilled").length, 1);
    const winner = results[0].status === "fulfilled" ? "first" : "second";
    assert.equal(await readFile(outfile, "utf8"), winner);
    await assert.rejects(writeNew(outfile, "replacement"), /EEXIST/);
    assert.equal(await readFile(outfile, "utf8"), winner);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
