import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), "night-streak-accept-"));

function execute(...args: string[]) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  if (result.error) {
    throw result.error;
  }
  return result;
}

function okay(...args: string[]) {
  const result = execute(...args);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

try {
  const plan = ["--plan", "samples/night.json"];
  const captures = ["Pine", "Bluff", "West"].map(station => {
    const path = join(scratch, station + ".wire");
    const encoded = okay("encode", "--entries", "samples/" + station.toLowerCase() + ".json", "--out", path);
    assert.ok(encoded.bytes > 100);
    return { station, path };
  });
  const inputs = captures.flatMap(({ station, path }) => ["--capture", station + "=" + path]);
  const detailed = okay("review", ...plan, ...inputs, "--chunk", "1");
  assert.equal(detailed.status, "ready");
  assert.equal(detailed.counts.confirmed, 1);
  assert.equal(detailed.counts.isolated, 1);
  assert.equal(detailed.exposure.regions.find((r: { region: string }) => r.region === "ridge").jointMs, 9896);
  const group = detailed.groups.find((r: { state: string }) => r.state === "confirmed");
  assert.deepEqual(group.members, ["Bluff:3", "Pine:3"]);
  assert.equal(group.links[0].centerGapMs, 13);
  assert.equal(okay("compare", ...plan, ...inputs, "--widths", "1,2,31,4096").same, true);
  const clarity = okay("explain", ...plan, ...inputs, "--id", "Pine:3");
  assert.equal(clarity.group.id, group.id);
  assert.equal(clarity.bytes.length, 4);
  assert.ok(clarity.bytes.every((item: { hex: string }) => item.hex.startsWith("7e") && item.hex.endsWith("7e")));

  const edition = join(scratch, "edition.json");
  assert.equal(okay("issue", ...plan, ...inputs, "--out", edition).confirmed, 1);
  assert.equal(okay("verify", ...plan, ...inputs, "--edition", edition, "--chunk", "3").verified, true);
  const original = await readFile(edition, "utf8");
  const duplicateIssue = execute("issue", ...plan, ...inputs, "--out", edition);
  assert.equal(duplicateIssue.status, 2);
  assert.match(duplicateIssue.stderr, /EEXIST/);
  assert.equal(await readFile(edition, "utf8"), original);
  const tampered = JSON.parse(original);
  tampered.confirmed[0].members = ["Pine:3"];
  const edited = join(scratch, "edited.json");
  await writeFile(edited, JSON.stringify(tampered));
  const failed = execute("verify", ...plan, ...inputs, "--edition", edited);
  assert.equal(failed.status, 3);
  assert.ok(JSON.parse(failed.stdout).reasons.includes("confirmed"));

  // --- 成组回传：Pine 把 seq 1..3 打包进一条 kind-6 组帧 -----------------
  const groupEntries = [
    { type: "open", station: "Pine", night: "demo-night", device: "cam-Pine" },
    {
      group: [
        { type: "sync", seq: 1, tick: 0, utcMs: 1800000000000, errorMs: 4 },
        { type: "sky", seq: 2, tick: 0, endTick: 10000, cloud: 20, shutter: "open" },
        { type: "streak", seq: 3, tick: 2000, event: "arc", azimuth: 359, elevation: 30, pixels: 40, magnitude: 1.4 },
      ],
    },
    { type: "sync", seq: 4, tick: 10000, utcMs: 1800000010000, errorMs: 4 },
    { type: "close", seq: 5, tick: 10000 },
  ];
  const groupEntriesPath = join(scratch, "pine-group-entries.json");
  await writeFile(groupEntriesPath, JSON.stringify(groupEntries));
  const pineGroupWire = join(scratch, "pine-group.wire");
  const encodedGroup = okay("encode", "--entries", groupEntriesPath, "--out", pineGroupWire);
  assert.ok(encodedGroup.bytes > 100);
  const groupInputs = [
    "--capture", "Pine=" + pineGroupWire,
    "--capture", "Bluff=" + captures[1].path,
    "--capture", "West=" + captures[2].path,
  ];
  const groupReview = okay("review", ...plan, ...groupInputs, "--chunk", "1");
  assert.equal(groupReview.status, "ready");
  assert.equal(groupReview.counts.confirmed, 1);
  assert.deepEqual(groupReview.groups.find((r: { state: string }) => r.state === "confirmed").members, ["Bluff:3", "Pine:3"]);
  assert.equal(groupReview.bundles.length, 1);
  assert.equal(groupReview.bundles[0].memberCount, 3);
  assert.deepEqual(groupReview.bundles[0].members.map((m: { seq: number }) => m.seq), [1, 2, 3]);
  assert.equal(okay("bundles", ...plan, ...groupInputs, "--chunk", "1").bundles[0].members.length, 3);
  assert.equal(okay("compare", ...plan, ...groupInputs, "--widths", "1,2,31,4096").same, true);

  const groupClarity = okay("explain", ...plan, ...groupInputs, "--id", "Pine:3");
  assert.equal(groupClarity.bundles.length, 1);
  assert.equal(groupClarity.bundleBytes.length, 1);
  const groupFile = await readFile(pineGroupWire);
  const bundleHex = groupClarity.bundleBytes[0];
  assert.equal(bundleHex.hex, groupFile.subarray(bundleHex.from, bundleHex.to).toString("hex"));
  assert.ok(bundleHex.hex.startsWith("7e") && bundleHex.hex.endsWith("7e"));
  const streakHash = groupClarity.sighting.evidence.streak.span.sha256;
  const streakEvidence = groupClarity.bytes.find((item: { span: { sha256: string } }) => item.span.sha256 === streakHash);
  assert.ok(streakEvidence);
  assert.equal(
    streakEvidence.hex,
    groupFile.subarray(streakEvidence.span.from, streakEvidence.span.to).toString("hex"),
  );

  // 同一批数据由另一台读取器改回逐条发送（第二个 Pine 来源），不得新增观测。
  const mergedInputs = [
    "--capture", "Pine=" + pineGroupWire,
    "--capture", "Pine=" + captures[0].path,
    "--capture", "Bluff=" + captures[1].path,
    "--capture", "West=" + captures[2].path,
  ];
  const mergedReview = okay("review", ...plan, ...mergedInputs, "--chunk", "1");
  assert.equal(mergedReview.status, "ready");
  assert.deepEqual(mergedReview.counts, { eligible: 3, held: 0, confirmed: 1, isolated: 1, needsReview: 0 });
  assert.ok(mergedReview.merges.some((m: { station: string; seq: number; deliveries: unknown[] }) =>
    m.station === "Pine" && m.seq === 3 && m.deliveries.length === 2));
  const mergedClarity = okay("explain", ...plan, ...mergedInputs, "--id", "Pine:3");
  assert.equal(mergedClarity.evidence.length, 8);
  const groupEdition = join(scratch, "edition-group.json");
  assert.equal(okay("issue", ...plan, ...mergedInputs, "--out", groupEdition).confirmed, 1);
  assert.equal(okay("verify", ...plan, ...mergedInputs, "--edition", groupEdition, "--chunk", "4").verified, true);

  const originalCapture = await readFile(captures[1].path);
  await writeFile(captures[1].path, originalCapture.subarray(0, -2));
  const provisional = okay("review", ...plan, ...inputs, "--chunk", "2");
  assert.equal(provisional.status, "partial");
  assert.equal(provisional.counts.confirmed, 0);
  assert.ok(provisional.diagnostics.some((d: { faults: { code: string }[] }) =>
    d.faults.some(f => f.code === "truncated"),
  ));
  assert.equal(execute("issue", ...plan, ...inputs, "--out", join(scratch, "partial.json")).status, 2);
  console.log("跨块成帧、可见时窗、跨站往来、原字节回查、清单验真、损坏尾段拦截、成组读取与跨格式合并通过");
} finally {
  await rm(scratch, { recursive: true, force: true });
}
