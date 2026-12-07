import assert from "node:assert/strict";
import test from "node:test";
import {
  checkLatestRelease, compareVersions, downloadAndInstallLatestUpdate,
  LATEST_RELEASE_URL, LATEST_ZIP_URL,
} from "../../../extension/lib/updater.js";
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

test("update install writes verified release files into the selected extension folder", async () => {
  const previous = {
    chrome: globalThis.chrome,
    fetch: globalThis.fetch,
    indexedDB: globalThis.indexedDB,
    window: globalThis.window,
    setTimeout: globalThis.setTimeout,
  };
  const archive = new ZipArchive();
  archive.add("manifest.json", JSON.stringify({ name: "Scribble Hub to EPUB", version: "0.2.0" }));
  archive.add("lib/sample.js", "export const updated = true;");
  const zipBytes = await archive.toUint8Array();
  const writtenFiles = new Map();
  const storedValues = new Map();
  let reloadCount = 0;
  let scheduled;
  const makeDirectory = (prefix = "") => ({
    async getDirectoryHandle(name) { return makeDirectory(`${prefix}${name}/`); },
    async getFileHandle(name) {
      const filePath = `${prefix}${name}`;
      return {
        async getFile() {
          return { async text() { return JSON.stringify({ name: "Scribble Hub to EPUB", version: "0.1.0" }); } };
        },
        async createWritable() {
          return {
            async write(bytes) { writtenFiles.set(filePath, new TextDecoder().decode(bytes)); },
            async close() {},
          };
        },
      };
    },
  });
  const database = {
    objectStoreNames: { contains: () => false },
    createObjectStore() {},
    transaction() {
      const tx = {
        objectStore: () => ({
          get(key) {
            const request = {};
            queueMicrotask(() => { request.result = storedValues.get(key); request.onsuccess?.(); });
            return request;
          },
          put(value, key) {
            storedValues.set(key, value);
            queueMicrotask(() => tx.oncomplete?.());
          },
        }),
      };
      return tx;
    },
  };
  globalThis.indexedDB = {
    open() {
      const request = { result: database };
      queueMicrotask(() => { request.onupgradeneeded?.(); request.onsuccess?.(); });
      return request;
    },
  };
  globalThis.window = { showDirectoryPicker: async () => makeDirectory() };
  globalThis.chrome = { runtime: { reload: () => { reloadCount += 1; } } };
  globalThis.fetch = async (url, options) => {
    assert.equal(url, LATEST_ZIP_URL);
    assert.equal(options.credentials, "include");
    return { url, ok: true, status: 200, arrayBuffer: async () => zipBytes.buffer.slice(
      zipBytes.byteOffset, zipBytes.byteOffset + zipBytes.byteLength,
    ) };
  };
  globalThis.setTimeout = (callback, delay) => { scheduled = { callback, delay }; };

  try {
    const statuses = [];
    const installedVersion = await downloadAndInstallLatestUpdate({ onStatus: (status) => statuses.push(status) });

    assert.equal(installedVersion, "0.2.0");
    assert.deepEqual([...writtenFiles.entries()], [
      ["manifest.json", JSON.stringify({ name: "Scribble Hub to EPUB", version: "0.2.0" })],
      ["lib/sample.js", "export const updated = true;"],
    ]);
    assert.ok(storedValues.size > 0);
    assert.match(statuses.at(-1), /Updated to v0\.2\.0/);
    assert.equal(scheduled.delay, 350);
    scheduled.callback();
    assert.equal(reloadCount, 1);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  }
});

test("update install reports when IndexedDB cannot save the chosen extension folder", async () => {
  const previous = {
    fetch: globalThis.fetch,
    indexedDB: globalThis.indexedDB,
    window: globalThis.window,
  };
  const archive = new ZipArchive();
  archive.add("manifest.json", JSON.stringify({ name: "Scribble Hub to EPUB", version: "0.2.0" }));
  const zipBytes = await archive.toUint8Array();
  globalThis.fetch = async () => ({
    url: LATEST_ZIP_URL,
    ok: true,
    status: 200,
    arrayBuffer: async () => zipBytes.buffer.slice(zipBytes.byteOffset, zipBytes.byteOffset + zipBytes.byteLength),
  });
  globalThis.indexedDB = {
    open() {
      const request = {};
      queueMicrotask(() => {
        request.error = new Error("IndexedDB unavailable");
        request.onerror?.();
      });
      return request;
    },
  };
  globalThis.window = {
    showDirectoryPicker: async () => ({
      async getFileHandle() {
        return { async getFile() { return { async text() {
          return JSON.stringify({ name: "Scribble Hub to EPUB", version: "0.1.0" });
        } }; } };
      },
    }),
  };

  try {
    await assert.rejects(
      downloadAndInstallLatestUpdate({ forcePickFolder: true }),
      /IndexedDB unavailable/,
    );
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  }
});

test("update install reuses a permitted folder and prompts again when permission is denied", async () => {
  const previous = {
    chrome: globalThis.chrome,
    fetch: globalThis.fetch,
    indexedDB: globalThis.indexedDB,
    window: globalThis.window,
    setTimeout: globalThis.setTimeout,
  };
  const archive = new ZipArchive();
  archive.add("manifest.json", JSON.stringify({ name: "Scribble Hub to EPUB", version: "0.2.0" }));
  const zipBytes = await archive.toUint8Array();

  try {
    for (const permission of ["granted", "denied"]) {
      const writtenFiles = new Map();
      const storedValues = new Map();
      let pickerCalls = 0;
      let permissionCalls = 0;
      const makeDirectory = (label) => ({
        async requestPermission() {
          permissionCalls += 1;
          return permission;
        },
        async getFileHandle(name, options = {}) {
          if (!options.create) {
            return { async getFile() { return { async text() {
              return JSON.stringify({ name: "Scribble Hub to EPUB", version: "0.1.0" });
            } }; } };
          }
          return {
            async createWritable() {
              return {
                async write(bytes) { writtenFiles.set(`${label}/${name}`, new TextDecoder().decode(bytes)); },
                async close() {},
              };
            },
          };
        },
      });
      const savedDirectory = makeDirectory("saved");
      const pickedDirectory = makeDirectory("picked");
      storedValues.set("extensionInstallDir", savedDirectory);
      const database = {
        objectStoreNames: { contains: () => true },
        transaction() {
          const tx = {
            objectStore: () => ({
              get(key) {
                const request = {};
                queueMicrotask(() => {
                  request.result = storedValues.get(key);
                  request.onsuccess?.();
                });
                return request;
              },
              put(value, key) {
                storedValues.set(key, value);
                queueMicrotask(() => tx.oncomplete?.());
              },
            }),
          };
          return tx;
        },
      };
      globalThis.indexedDB = {
        open() {
          const request = { result: database };
          queueMicrotask(() => request.onsuccess?.());
          return request;
        },
      };
      globalThis.fetch = async () => ({
        url: LATEST_ZIP_URL,
        ok: true,
        status: 200,
        arrayBuffer: async () => zipBytes.buffer.slice(zipBytes.byteOffset, zipBytes.byteOffset + zipBytes.byteLength),
      });
      globalThis.window = {
        showDirectoryPicker: async () => {
          pickerCalls += 1;
          return pickedDirectory;
        },
      };
      globalThis.chrome = { runtime: { reload() {} } };
      globalThis.setTimeout = () => 1;

      await downloadAndInstallLatestUpdate();

      assert.equal(permissionCalls, 1);
      assert.equal(pickerCalls, permission === "granted" ? 0 : 1);
      assert.ok(writtenFiles.has(`${permission === "granted" ? "saved" : "picked"}/manifest.json`));
      assert.equal(storedValues.get("extensionInstallDir"), permission === "granted" ? savedDirectory : pickedDirectory);
    }
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  }
});
