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

  const originalCapture = await readFile(captures[1].path);
  await writeFile(captures[1].path, originalCapture.subarray(0, -2));
  const provisional = okay("review", ...plan, ...inputs, "--chunk", "2");
  assert.equal(provisional.status, "partial");
  assert.equal(provisional.counts.confirmed, 0);
  assert.ok(provisional.diagnostics.some((d: { faults: { code: string }[] }) =>
    d.faults.some(f => f.code === "truncated"),
  ));
  assert.equal(execute("issue", ...plan, ...inputs, "--out", join(scratch, "partial.json")).status, 2);
  console.log("跨块成帧、可见时窗、跨站往来、原字节回查、清单验真及损坏尾段拦截通过");
} finally {
  await rm(scratch, { recursive: true, force: true });
}
