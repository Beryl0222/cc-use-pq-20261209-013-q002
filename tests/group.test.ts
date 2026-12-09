import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  crc32,
  encodeFrameBody,
  escapeBytes,
  FLAG,
  frameBytes,
  FrameReader,
  GROUP_KIND,
  MAX_GROUP_PAYLOAD,
  sha256,
  type WireEvent,
} from "../src/wire/frames.js";
import { groupRecordsFrame, parseGroupFrame } from "../src/wire/group.js";
import { mergeStationCaptures } from "../src/station/merge.js";
import { screen } from "../src/station/eligibility.js";
import { explain, loadNight, reviewNight } from "../src/ledger/night.js";
import { canonical, inspectEvidence, makeEdition, verifyEdition } from "../src/ledger/issue.js";
import type { CaptureRecord } from "../src/station/schema.js";
import { capture, close, encode, open, plan, sky, streak, sync } from "./support.js";

const night = plan();
const pineStation = night.stations.find(station => station.id === "Pine")!;

function pineGroupedBytes(tick = 2000, azimuth = 359, event = "arc"): Buffer {
  return Buffer.concat([
    frameBytes(1, open("Pine")),
    groupRecordsFrame([sync(1, 0), sky(2, 0, 10000), streak(3, tick, event, azimuth)]),
    frameBytes(2, sync(4, 10000)),
    frameBytes(5, close(5)),
  ]);
}

function pineSingleBytes(tick = 2000, azimuth = 359, event = "arc"): Buffer {
  return encode(
    open("Pine"),
    sync(1, 0),
    sky(2, 0, 10000),
    streak(3, tick, event, azimuth),
    sync(4, 10000),
    close(5),
  );
}

/** Build a kind-6 frame with a corrupted outer CRC. */
function craftedOuterCorruptGroup(): Buffer {
  const bodies = [sync(1, 0), sky(2, 0, 10000), streak(3, 2000)].map(record => {
    const r = record as CaptureRecord;
    return encodeFrameBody(
      ({ open: 1, sync: 2, sky: 3, streak: 4, close: 5 } as Record<string, number>)[r.type]!,
      Buffer.from(JSON.stringify(record), "utf8"),
    );
  });
  const count = Buffer.alloc(2);
  count.writeUInt16BE(bodies.length, 0);
  const container = Buffer.concat([
    Buffer.from([1]),
    count,
    ...bodies.flatMap(body => {
      const len = Buffer.alloc(2);
      len.writeUInt16BE(body.length, 0);
      return [len, body];
    }),
  ]);
  const outer = encodeFrameBody(GROUP_KIND, container, MAX_GROUP_PAYLOAD);
  outer.writeUInt32BE((outer.readUInt32BE(outer.length - 4) ^ 1) >>> 0, outer.length - 4);
  return Buffer.concat([Buffer.from([FLAG]), escapeBytes(outer), Buffer.from([FLAG])]);
}

async function withScratch<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "group-review-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("group frame decodes ordered binary members with file-accurate spans", () => {
  const group = groupRecordsFrame([sync(1, 0), sky(2, 0, 10000), streak(3, 2000)]);
  const readerEvents: WireEvent[] = [];
  const reader = new FrameReader(event => readerEvents.push(event));
  reader.push(group);
  reader.finish();
  const event = readerEvents[0]!;
  assert.equal(event.type, "frame");
  if (event.type !== "frame") throw new Error("expected frame");
  assert.equal(event.kind, GROUP_KIND);
  assert.deepEqual(event.span, { from: 0, to: group.length, sha256: sha256(group) });
  const parsed = parseGroupFrame(event.body!, event.offsets!);
  assert.equal(parsed.members.length, 3);
  assert.deepEqual(parsed.members.map(m => m.index), [0, 1, 2]);
  assert.deepEqual(parsed.members.map(m => m.status), ["ok", "ok", "ok"]);
  assert.deepEqual(parsed.members[2]!.record, streak(3, 2000));
  const memberBodies = [
    encodeFrameBody(2, Buffer.from(JSON.stringify(sync(1, 0)), "utf8")),
    encodeFrameBody(3, Buffer.from(JSON.stringify(sky(2, 0, 10000)), "utf8")),
    encodeFrameBody(4, Buffer.from(JSON.stringify(streak(3, 2000)), "utf8")),
  ];
  parsed.members.forEach((member, i) => {
    const span = member.span!;
    assert.ok(span.from < span.to);
    // The span is a literal contiguous slice of the wire file.
    assert.equal(sha256(group.subarray(span.from, span.to)), span.sha256);
    // And that slice is exactly the outer-escaped member body.
    assert.equal(group.subarray(span.from, span.to).equals(escapeBytes(memberBodies[i]!)), true);
    assert.equal(span.to - span.from, escapeBytes(memberBodies[i]!).length);
  });
  assert.ok(parsed.members[0]!.span!.from < parsed.members[1]!.span!.from);
  assert.ok(parsed.members[1]!.span!.to <= parsed.members[2]!.span!.from);
});

test("chunk splits never change group membership, order or member ranges", () => {
  const bytes = pineGroupedBytes();
  const references = [1, 2, 3, 7, 13, 31, 4096].map(width => capture("Pine", bytes, width, night));
  for (const result of references) {
    assert.equal(result.complete, true, JSON.stringify(result.faults));
    assert.equal(result.bundles.length, 1);
    assert.deepEqual(result.bundles[0]!.members.map(m => m.seq), [1, 2, 3]);
    assert.deepEqual(result.accepted.map(e => e.record.seq), [1, 2, 3, 4, 5]);
  }
  const first = references[0]!.bundles[0]!;
  for (const result of references.slice(1)) {
    assert.deepEqual(result.bundles[0]!.span, first.span);
    assert.deepEqual(result.bundles[0]!.members.map(m => m.span), first.members.map(m => m.span));
  }
  const reviews = [1, 2, 31, 4096].map(width =>
    JSON.stringify(reviewNight(night, [capture("Pine", bytes, width, night)])));
  assert.equal(new Set(reviews).size, 1);
});

test("outer group checksum failure gates every member and keeps the fault span", () => {
  const badGroup = craftedOuterCorruptGroup();
  const openFrame = frameBytes(1, open("Pine"));
  const bytes = Buffer.concat([openFrame, badGroup]);
  const result = capture("Pine", bytes, 1, night);
  assert.equal(result.bundles.length, 0);
  assert.ok(result.faults.some(f => f.code === "checksum"));
  const checksumFault = result.faults.find(f => f.code === "checksum")!;
  assert.equal(checksumFault.span!.sha256, sha256(badGroup));
  assert.equal(checksumFault.span!.from, openFrame.length);
  const report = screen(result, pineStation, night);
  assert.deepEqual(report.sightings, []);
});

test("a bad member is named by index and range while siblings and the raw group survive", async () => {
  await withScratch(async dir => {
    const badSky = encodeFrameBody(3, Buffer.from(JSON.stringify(sky(2, 0, 10000)), "utf8"));
    badSky.writeUInt32BE((badSky.readUInt32BE(badSky.length - 4) ^ 0xdead) >>> 0, badSky.length - 4);
    const containerBodies = [
      encodeFrameBody(2, Buffer.from(JSON.stringify(sync(1, 0)), "utf8")),
      badSky,
      encodeFrameBody(4, Buffer.from(JSON.stringify(streak(3, 2000)), "utf8")),
    ];
    const container = Buffer.concat([
      Buffer.from([1]),
      (() => { const c = Buffer.alloc(2); c.writeUInt16BE(3, 0); return c; })(),
      ...containerBodies.flatMap(body => {
        const len = Buffer.alloc(2);
        len.writeUInt16BE(body.length, 0);
        return [len, body];
      }),
    ]);
    const outerBody = encodeFrameBody(GROUP_KIND, container, MAX_GROUP_PAYLOAD);
    const groupWire = Buffer.concat([Buffer.from([FLAG]), escapeBytes(outerBody), Buffer.from([FLAG])]);
    const bytes = Buffer.concat([
      frameBytes(1, open("Pine")),
      groupWire,
      frameBytes(2, sync(4, 10000)),
      frameBytes(5, close(5)),
    ]);
    const path = join(dir, "bad-member.wire");
    await writeFile(path, bytes);
    const review = await loadNight(night, [{ station: "Pine", path }], 1);
    const bundle = review.bundles[0]!;
    assert.equal(bundle.memberCount, 3);
    assert.deepEqual(bundle.members.map(m => [m.index, m.status]), [
      [0, "accepted"],
      [1, "fault"],
      [2, "accepted"],
    ]);
    assert.equal(bundle.members[0]!.seq, 1);
    assert.equal(bundle.members[2]!.seq, 3);
    const bad = bundle.members[1]!;
    assert.equal(bad.seq, null);
    assert.equal(bad.code, "checksum");
    assert.ok(bad.span);
    assert.equal(sha256(bytes.subarray(bad.span!.from, bad.span!.to)), bad.span!.sha256);
    const faults = review.diagnostics[0]!.faults;
    const memberFault = faults.find(f => f.code === "group_member")!;
    assert.equal(memberFault.memberIndex, 1);
    assert.equal(memberFault.groupSpan?.sha256, bundle.span.sha256);
    assert.ok(review.reviewItems.some(item => item.code === "group_member" && item.memberIndex === 1));
    // The original group is still locatable and byte-for-byte readable.
    const groupHex = await inspectEvidence(
      { station: "Pine", span: bundle.span, file: path },
      [{ station: "Pine", path }],
    );
    assert.equal(groupHex, groupWire.toString("hex"));
    const badHex = await inspectEvidence(
      { station: "Pine", span: bad.span!, file: path },
      [{ station: "Pine", path }],
    );
    assert.equal(badHex, bytes.subarray(bad.span!.from, bad.span!.to).toString("hex"));
    // Good sibling streak still becomes a sighting (capture is flagged incomplete).
    assert.equal(review.screens[0]!.sightings[0]!.id, "Pine:3");
    assert.equal(review.status, "partial");
  });
});

test("schema-invalid member reports schema with its order index", () => {
  // A member whose JSON lacks required fields passes the inner CRC but fails
  // the record schema; the group outer frame stays valid.
  const groupWire = groupRecordsFrame([{ type: "streak", seq: 3 } as unknown as CaptureRecord]);
  const bytes = Buffer.concat([frameBytes(1, open("Pine")), groupWire, frameBytes(5, close(2))]);
  const result = capture("Pine", bytes, 5, night);
  const view = result.bundles[0]!.members[0]!;
  assert.equal(view.status, "fault");
  assert.equal(view.code, "schema");
  assert.equal(result.faults.find(f => f.code === "group_member")!.memberIndex, 0);
});

test("group and one-by-one re-send of identical content merge evidence without new sightings", async () => {
  await withScratch(async dir => {
    const groupedPath = join(dir, "pine-group.wire");
    const singlePath = join(dir, "pine-single.wire");
    const bluffPath2 = join(dir, "bluff.wire");
    const westPath = join(dir, "west.wire");
    await writeFile(groupedPath, pineGroupedBytes());
    await writeFile(singlePath, pineSingleBytes());
    await writeFile(bluffPath2, encode(open("Bluff"), sync(1, 0), sky(2, 0, 10000), streak(3, 2013, "arc", 1), sync(4, 10000), close(5)));
    await writeFile(westPath, encode(open("West"), sync(1, 0), sky(2, 0, 10000), streak(3, 2001, "arc", 359, 40, 30), sync(4, 10000), close(5)));
    const inputs = [
      { station: "Pine", path: groupedPath },
      { station: "Pine", path: singlePath },
      { station: "Bluff", path: bluffPath2 },
      { station: "West", path: westPath },
    ];
    const review = await loadNight(night, inputs, 1);
    assert.equal(review.status, "ready", JSON.stringify(review.diagnostics));
    assert.deepEqual(review.counts, { eligible: 3, held: 0, confirmed: 1, isolated: 1, needsReview: 0 });
    const confirmed = review.groups.find(g => g.state === "confirmed")!;
    assert.deepEqual(confirmed.members, ["Bluff:3", "Pine:3"]);
    const pineMerge3 = review.merges.find(m => m.station === "Pine" && m.seq === 3)!;
    assert.equal(pineMerge3.deliveries.length, 2);
    assert.deepEqual(pineMerge3.deliveries.map(d => d.form).sort(), ["bundle", "frame"]);
    assert.notEqual(pineMerge3.deliveries[0]!.span.sha256, pineMerge3.deliveries[1]!.span.sha256);

    const why = explain(review, "Pine:3");
    assert.equal(why.sighting.contentKey, pineMerge3.contentKey);
    // Two streak spans + two sky spans + four sync anchor deliveries = 8 refs.
    assert.equal(why.evidence.length, 8);
    const streakRefs = why.evidence.filter(ref =>
      ref.span.sha256 === why.sighting.evidence.streak.span.sha256 ||
      pineMerge3.deliveries.some(d => d.span.sha256 === ref.span.sha256));
    assert.equal(streakRefs.length, 2);
    for (const ref of streakRefs) {
      const hex = await inspectEvidence(ref, inputs);
      const fileBytes = await readFile(ref.file!);
      assert.equal(hex, fileBytes.subarray(ref.span.from, ref.span.to).toString("hex"));
    }
    assert.equal(why.bundles.length, 1);
    const groupHex = await inspectEvidence(
      { station: "Pine", span: why.bundles[0]!.span, file: why.bundles[0]!.file },
      inputs,
    );
    const groupedFile = await readFile(groupedPath);
    assert.equal(groupHex, groupedFile.subarray(why.bundles[0]!.span.from, why.bundles[0]!.span.to).toString("hex"));

    // The same merged review recomputes identically at every chunk width.
    for (const width of [2, 3, 31, 4096]) {
      const again = await loadNight(night, inputs, width);
      assert.equal(JSON.stringify(again), JSON.stringify(review));
    }

    // Edition issued from the merged ledger verifies at a different chunk width.
    const edition = makeEdition(night, review);
    const reRead = await loadNight(night, inputs, 4096);
    assert.deepEqual(verifyEdition(edition, night, reRead), { verified: true, reasons: [] });
    assert.equal(edition.bundles.length, 1);
    assert.deepEqual(edition.bundles[0]!.members.map(m => m.seq), [1, 2, 3]);
    assert.equal(edition.merges.some(m => m.id === "Pine:3" && m.deliveries.length === 2), true);
  });
});

test("same sequence with different content across readers stays in pending review", async () => {
  await withScratch(async dir => {
    const groupedPath = join(dir, "pine-group.wire");
    const conflictingPath = join(dir, "pine-conflict.wire");
    await writeFile(groupedPath, pineGroupedBytes(2000, 359, "arc"));
    await writeFile(conflictingPath, pineSingleBytes(2000, 12, "other"));
    const merged = mergeStationCaptures([
      capture("Pine", await readFile(groupedPath), 1, night),
      capture("Pine", await readFile(conflictingPath), 1, night),
    ]);
    assert.equal(merged.complete, false);
    assert.ok(merged.faults.some(f => f.code === "sequence_conflict" && f.seq === 3));
    const item = merged.reviewItems.find(r => r.code === "content_conflict" && r.seq === 3)!;
    assert.ok(item.deliveries && item.deliveries.length === 2);
    assert.equal(merged.accepted.some(e => e.record.seq === 3), false);

    const review = reviewNight(night, [merged, capture("Bluff", encode(
      open("Bluff"), sync(1, 0), sky(2, 0, 10000), streak(3, 2013, "arc", 1), sync(4, 10000), close(5))),
      capture("West", standardWest())]);
    assert.equal(review.status, "partial");
    assert.equal(review.counts.eligible, 2);
    assert.equal(review.counts.confirmed, 0);
    assert.throws(() => makeEdition(night, review), /all complete/);
  });
});

function standardWest(): Buffer {
  return encode(open("West"), sync(1, 0), sky(2, 0, 10000), streak(3, 2001, "arc", 359, 40, 30), sync(4, 10000), close(5));
}

test("in-stream group then different-content single frame quarantines the sequence", () => {
  const bytes = Buffer.concat([
    frameBytes(1, open("Pine")),
    groupRecordsFrame([sync(1, 0), sky(2, 0, 10000), streak(3, 2000, "arc", 359)]),
    frameBytes(4, streak(3, 2000, "other", 12)),
    frameBytes(2, sync(4, 10000)),
    frameBytes(5, close(5)),
  ]);
  const result = capture("Pine", bytes, 1, night);
  assert.ok(result.faults.some(f => f.code === "sequence_conflict" && f.seq === 3));
  assert.equal(result.accepted.some(e => e.record.seq === 3), false);
  assert.deepEqual(screen(result, pineStation, night).sightings, []);
});

test("edition verification detects reordered members and changed fields", async () => {
  await withScratch(async dir => {
    const goodPath = join(dir, "pine-good.wire");
    await writeFile(goodPath, pineGroupedBytes(2000, 359));
    const bluff = join(dir, "bluff.wire");
    const west = join(dir, "west.wire");
    await writeFile(bluff, encode(open("Bluff"), sync(1, 0), sky(2, 0, 10000), streak(3, 2013, "arc", 1), sync(4, 10000), close(5)));
    await writeFile(west, standardWest());
    const inputs = [
      { station: "Pine", path: goodPath },
      { station: "Bluff", path: bluff },
      { station: "West", path: west },
    ];
    const review = await loadNight(night, inputs, 1);
    assert.equal(review.status, "ready");
    const edition = makeEdition(night, review);

    // Tamper the issued manifest: reverse member order without recomputing digest.
    const tampered = JSON.parse(JSON.stringify(edition)) as typeof edition;
    tampered.bundles[0]!.members.reverse();
    const tamperedResult = verifyEdition(tampered, night, review);
    assert.equal(tamperedResult.verified, false);
    assert.ok(tamperedResult.reasons.includes("bundles"));
    assert.ok(tamperedResult.reasons.includes("edition_digest"));

    // Recompute the digest after reordering: field comparison still catches it.
    const { digest: _digest, ...payload } = tampered;
    void _digest;
    tampered.digest = sha256(canonical(payload));
    const reDigestResult = verifyEdition(tampered, night, review);
    assert.equal(reDigestResult.verified, false);
    assert.ok(reDigestResult.reasons.includes("bundles"));

    // Change a member field in the source capture and re-verify the old edition.
    const changedPath = join(dir, "pine-changed.wire");
    await writeFile(changedPath, pineGroupedBytes(2000, 358.5));
    const changedInputs = [{ station: "Pine", path: changedPath }, ...inputs.slice(1)];
    const changedReview = await loadNight(night, changedInputs, 1);
    const changedResult = verifyEdition(edition, night, changedReview);
    assert.equal(changedResult.verified, false);
    assert.ok(changedResult.reasons.includes("bundles"));
    assert.ok(changedResult.reasons.includes("sources"));
  });
});

test("a half-read group never exposes its observations; full re-read is consistent", () => {
  const bytes = pineGroupedBytes();
  const openFrameLength = frameBytes(1, open("Pine")).length;
  const groupLength = bytes.length - openFrameLength - frameBytes(2, sync(4, 10000)).length - frameBytes(5, close(5)).length;
  const cut = openFrameLength + Math.floor(groupLength / 2);
  const half = bytes.subarray(0, cut);
  const partial = capture("Pine", half, 1, night);
  assert.equal(partial.bundles.length, 0);
  assert.ok(partial.faults.some(f => f.code === "truncated"));
  assert.deepEqual(screen(partial, pineStation, night).sightings, []);

  const fullWidth1 = capture("Pine", bytes, 1, night);
  const fullWide = capture("Pine", bytes, 4096, night);
  const screen1 = screen(fullWidth1, pineStation, night);
  const screenWide = screen(fullWide, pineStation, night);
  assert.equal(screen1.sightings[0]!.state, "eligible");
  assert.deepEqual(
    screen1.sightings[0]!.bundle?.group,
    screenWide.sightings[0]!.bundle?.group,
  );
  assert.deepEqual(
    screen1.sightings[0]!.allEvidence.map(e => e.span),
    screenWide.sightings[0]!.allEvidence.map(e => e.span),
  );
});

test("old one-by-one data on the same card keeps its original behavior", () => {
  const bytes = pineSingleBytes();
  const result = capture("Pine", bytes, 1, night);
  assert.equal(result.complete, true);
  assert.equal(result.bundles.length, 0);
  assert.deepEqual(result.accepted.map(e => e.record.seq), [1, 2, 3, 4, 5]);
  const report = screen(result, pineStation, night);
  assert.equal(report.sightings[0]!.state, "eligible");
  assert.equal(report.sightings[0]!.bundle, undefined);
  assert.equal(report.sightings[0]!.allEvidence.length, 4);
});

test("crc helper vector is unchanged for group machinery", () => {
  assert.equal(crc32(Buffer.from("123456789")), 0xcbf43926);
});
