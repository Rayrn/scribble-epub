import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { nextVersion } from "../../../scripts/next-version.mjs";

const script = fileURLToPath(new URL("../../../scripts/next-version.mjs", import.meta.url));

test("the patch is one more than the highest tag for the manifest's major and minor", () => {
  assert.deepEqual(nextVersion("0.2.0", ["v0.1.22", "v0.2.23", "v0.2.24"]), { version: "0.2.25", latestTag: "v0.2.24" });
  // Numeric, not alphabetical, ordering.
  assert.equal(nextVersion("0.2.0", ["v0.2.9", "v0.2.23", "v0.2.100"]).version, "0.2.101");
});

test("a minor or major with no release yet starts at patch 0", () => {
  assert.deepEqual(nextVersion("0.3.0", ["v0.2.24"]), { version: "0.3.0", latestTag: null });
  assert.equal(nextVersion("1.0.0", ["v0.9.9"]).version, "1.0.0");
  assert.equal(nextVersion("0.3.0", []).version, "0.3.0");
});

test("only exact vMAJOR.MINOR.N tags count", () => {
  const junk = ["v0.2.x", "0.2.50", "v0.2.5-beta", "v0.20.7", "v10.2.7", "v0.2", "latest", ""];
  assert.equal(nextVersion("0.2.0", [...junk, "v0.2.3"]).version, "0.2.4");
  assert.equal(nextVersion("0.2.0", junk).version, "0.2.0");
});

test("zero-padded patches are read as decimal and refs/tags/ prefixes are ignored", () => {
  assert.equal(nextVersion("0.2.0", ["refs/tags/v0.2.010", "refs/tags/v0.2.9"]).version, "0.2.11");
  assert.equal(nextVersion("0.2.0", ["v0.2.08", "v0.2.09"]).version, "0.2.10");
  // The reported latest tag is the one that exists, not one rebuilt from its number.
  assert.deepEqual(nextVersion("0.2.0", ["refs/tags/v0.2.010", "v0.2.9"]), { version: "0.2.11", latestTag: "v0.2.010" });
});

test("a manifest version that is not major.minor.patch is rejected", () => {
  for (const bad of ["0.2", "v0.2.0", "", undefined, "0.2.x"]) {
    assert.throws(() => nextVersion(bad, []), /major\.minor\.patch/);
  }
});

test("the command line reads the manifest and tags from stdin", () => {
  const manifest = path.join(mkdtempSync(path.join(tmpdir(), "next-version-")), "manifest.json");
  writeFileSync(manifest, JSON.stringify({ version: "0.2.0" }));
  const run = (args, input) => spawnSync(process.execPath, [script, manifest, ...args], { input, encoding: "utf8" });

  assert.equal(run([], "v0.2.1\nv0.2.7\n").stdout, "0.2.8");
  assert.deepEqual(JSON.parse(run(["--json"], "v0.2.1\n").stdout), { version: "0.2.2", latestTag: "v0.2.1" });

  const bad = spawnSync(process.execPath, [script, manifest, "--nope"], { input: "", encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /Usage/);
});
