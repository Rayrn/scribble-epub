import assert from "node:assert/strict";
import test from "node:test";
import { compareVersions } from "../../../extension/lib/updater.js";
import { ZipArchive, unzipEntries } from "../../../extension/lib/zip.js";

test("unzipEntries and compareVersions handle release zip extraction and version checks", async () => {
  assert.equal(compareVersions("0.1.2", "0.1.1"), 1);
  assert.equal(compareVersions("v0.1.10", "0.1.2"), 1);
  assert.equal(compareVersions("0.1.3", "0.1.3"), 0);
  assert.equal(compareVersions("0.1.0", "0.1.1"), -1);

  const z = new ZipArchive();
  z.add("manifest.json", JSON.stringify({ name: "Scribble Hub to EPUB", version: "0.1.5" }));
  z.add("lib/sample.js", "export const x = 42;\n".repeat(40));
  const zipBytes = await z.toUint8Array();

  const files = await unzipEntries(zipBytes);
  assert.equal(files.length, 2);
  const mf = JSON.parse(new TextDecoder().decode(files.find((f) => f.path === "manifest.json").bytes));
  assert.equal(mf.version, "0.1.5");
});
