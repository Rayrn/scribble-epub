import assert from "node:assert/strict";
import test from "node:test";
import { checkLatestRelease, compareVersions, LATEST_RELEASE_URL } from "../../../extension/lib/updater.js";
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

test("release check compares the redirected GitHub tag with the installed extension version", async () => {
  const previousChrome = globalThis.chrome;
  const previousFetch = globalThis.fetch;
  globalThis.chrome = { runtime: { getManifest: () => ({ version: "0.1.8" }) } };
  let request;
  globalThis.fetch = async (url, options) => {
    request = { url, options };
    return { url: "https://github.com/Rayrn/scribble-epub/releases/tag/v0.1.10", status: 200 };
  };
  try {
    assert.deepEqual(await checkLatestRelease(), {
      currentVersion: "0.1.8",
      latestVersion: "0.1.10",
      updateAvailable: true,
      releaseUrl: "https://github.com/Rayrn/scribble-epub/releases/tag/v0.1.10",
    });
    assert.equal(request.url, LATEST_RELEASE_URL);
    assert.equal(request.options.credentials, "include");
    assert.equal(request.options.cache, "no-store");
  } finally {
    if (previousChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = previousChrome;
    globalThis.fetch = previousFetch;
  }
});

test("release check reports GitHub sign-in and inaccessible private releases", async () => {
  const previousChrome = globalThis.chrome;
  const previousFetch = globalThis.fetch;
  globalThis.chrome = { runtime: { getManifest: () => ({ version: "0.1.8" }) } };
  try {
    globalThis.fetch = async () => ({ url: "https://github.com/login", status: 200 });
    await assert.rejects(checkLatestRelease(), /Sign into github\.com/);

    globalThis.fetch = async () => ({ url: "https://github.com/Rayrn/scribble-epub/releases", status: 404 });
    await assert.rejects(checkLatestRelease(), /Could not access Rayrn\/scribble-epub releases/);

    globalThis.fetch = async () => ({ url: "https://github.com/Rayrn/scribble-epub/releases", status: 200 });
    assert.deepEqual(await checkLatestRelease(), {
      currentVersion: "0.1.8",
      latestVersion: null,
      updateAvailable: false,
      releaseUrl: "https://github.com/Rayrn/scribble-epub/releases",
    });
  } finally {
    if (previousChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = previousChrome;
    globalThis.fetch = previousFetch;
  }
});
