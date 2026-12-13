import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { createLockManager } from "./fake-locks.mjs";

const settle = () => new Promise((resolve) => setImmediate(resolve));

async function loadOffscreen(options = {}) {
  const listeners = [];
  const sent = [];
  const downloads = [];
  const revoked = [];
  const intervals = [];
  const chrome = { runtime: {
    onMessage: { addListener: (listener) => listeners.push(listener) },
    sendMessage(message) {
      sent.push(message);
      if (message.type === "DOWNLOAD") {
        return new Promise((resolve) => downloads.push({ message, resolve }));
      }
      return options.noListeners
        ? Promise.reject(new Error("Could not establish connection. Receiving end does not exist."))
        : Promise.resolve(undefined);
    },
  } };
  const sourceUrl = new URL("../../extension/offscreen.js", import.meta.url);
  const source = fs.readFileSync(sourceUrl, "utf8").replace(/^import .*;\s*$/gm, "");
  const locks = options.locks || createLockManager();
  const sandbox = {
    chrome,
    navigator: { locks },
    URL: {
      createObjectURL: () => "blob:generated-epub",
      revokeObjectURL: (url) => revoked.push(url),
    },
    Blob,
    AbortController,
    Promise,
    Date,
    Math,
    setInterval: (callback, delay) => intervals.push({ callback, delay }),
    runDownloadJob: options.runDownloadJob || (async () => {}),
  };
  vm.runInNewContext(source, sandbox, { filename: fileURLToPath(sourceUrl) });

  /** Deliver a message as chrome.runtime would; resolves to the reply, or undefined when unanswered. */
  function ask(message) {
    return new Promise((resolve) => {
      for (const listener of listeners) {
        const answersLater = listener(message, {}, (response) => resolve(JSON.parse(JSON.stringify(response))));
        if (answersLater !== true) resolve(undefined);
      }
    });
  }
  const statuses = () => sent.filter((message) => message.type === "RUNNER_STATUS").map(({ status }) => status);
  return { ask, sent, downloads, revoked, intervals, statuses, locks };
}

test("the runner runs a job, requests browser downloads, and clears generated volumes", async () => {
  const runCalls = [];
  let releaseRun;
  const runGate = new Promise((resolve) => { releaseRun = resolve; });
  const { ask, sent, downloads, revoked, statuses } = await loadOffscreen({
    runDownloadJob: async (config, callbacks) => {
      runCalls.push(config);
      callbacks.onStatus({ countText: "1 / 1", progressPercent: 100 });
      await callbacks.onVolume(new Uint8Array([1, 2, 3]), "Example.epub");
      await runGate;
    },
  });

  const config = { state: { seriesId: "123", title: "Example" }, startNumber: 1 };
  const reply = await ask({ type: "RUNNER_START", config });
  assert.equal(reply.ok, true);
  assert.equal(reply.status.running, true);
  await settle();
  assert.deepEqual(runCalls, [config]);
  const context = statuses()[0].context;
  assert.equal(typeof context.runId, "string");
  assert.deepEqual(context.state, config.state);
  assert.equal(context.startNumber, 1);
  assert.equal((await ask({ type: "RUNNER_GET_STATUS" })).running, true);

  const [download] = downloads;
  assert.equal(download.message.url, "blob:generated-epub");
  assert.equal(download.message.filename, "Example.epub");
  download.resolve({ downloadId: 42 });
  await settle();

  assert.deepEqual(await ask({ type: "RUNNER_CLEAR_VOLUMES" }), { ok: true });
  assert.deepEqual(revoked, ["blob:generated-epub"]);
  assert.equal(statuses().at(-1).volumes.length, 0);
  releaseRun();
  await settle();
  assert.equal(statuses().at(-1).running, false);
  assert.equal(sent.at(-1).type, "RUNNER_IDLE");
  assert.equal((await ask({ type: "RUNNER_GET_STATUS" })).running, false);
});

test("the runner refuses a second start, and Stop aborts the active run", async () => {
  let receivedSignal;
  const { ask } = await loadOffscreen({
    runDownloadJob: async (_config, { signal }) => {
      receivedSignal = signal;
      await new Promise(() => {});
    },
  });
  await ask({ type: "RUNNER_START", config: {} });
  assert.deepEqual(await ask({ type: "RUNNER_START", config: { duplicate: true } }), {
    error: "A background download is already running.",
  });
  assert.deepEqual(await ask({ type: "RUNNER_STOP" }), { ok: true });
  assert.equal(receivedSignal.aborted, true);
});

test("the runner holds the operation lock for a run and refuses to start while it is held elsewhere", async () => {
  let finishRun;
  const { ask, locks, sent, statuses } = await loadOffscreen({
    runDownloadJob: () => new Promise((resolve) => { finishRun = resolve; }),
  });
  const started = await ask({ type: "RUNNER_START", config: {} });
  assert.equal(started.ok, true);
  assert.equal(locks.held.has("scribble-epub-operation"), true);
  finishRun();
  await settle();
  await settle();
  assert.equal(locks.held.size, 0);
  assert.equal(statuses().at(-1).running, false);

  locks.held.add("scribble-epub-operation");
  const refused = await ask({ type: "RUNNER_START", config: {} });
  assert.match(refused.error, /in progress/);
  assert.equal(sent.at(-1).type, "RUNNER_IDLE");
  locks.held.delete("scribble-epub-operation");
  // The refused start leaves the runner free for the next one.
  const retried = await ask({ type: "RUNNER_START", config: {} });
  assert.equal(retried.ok, true);
});

test("the runner leaves other messages for the service worker to answer", async () => {
  const { ask } = await loadOffscreen();
  for (const type of ["START_RUN", "STOP_RUN", "DOWNLOAD", "UPDATE_LOCK_START", "RUNNER_STATUS"]) {
    assert.equal(await ask({ type }), undefined);
  }
});

test("a failed browser download ends the run", async () => {
  const { ask, downloads, statuses } = await loadOffscreen({
    runDownloadJob: async (_config, { onVolume }) => onVolume(new Uint8Array([1]), "failed.epub"),
  });
  await ask({ type: "RUNNER_START", config: {} });
  await settle();
  downloads[0].resolve({ error: "The user cancelled the download." });
  await settle();
  assert.equal(statuses().at(-1).running, false);
});

test("Stop ends a run at once while the browser download is pending, then cancels a late download ID", async () => {
  let downloadResult;
  const { ask, sent, downloads, statuses, locks } = await loadOffscreen({
    runDownloadJob: async (_config, { onVolume }) => {
      downloadResult = onVolume(new Uint8Array([1]), "cancelled.epub");
      await downloadResult;
    },
  });
  await ask({ type: "RUNNER_START", config: {} });
  await settle();
  await ask({ type: "RUNNER_STOP" });

  // The browser has not answered yet, but the run is already over and the lock is free.
  await assert.rejects(downloadResult, { name: "AbortError" });
  await settle();
  assert.equal(statuses().at(-1).running, false);
  assert.equal(locks.held.size, 0);
  assert.equal(sent.some((message) => message.type === "CANCEL_DOWNLOAD"), false);

  downloads[0].resolve({ downloadId: 91 });
  await settle();
  assert.ok(sent.some((message) => message.type === "CANCEL_DOWNLOAD" && message.downloadId === 91));
});

test("the runner stays open after Stop until a pending download request settles", async () => {
  const { ask, sent, downloads, intervals } = await loadOffscreen({
    runDownloadJob: async (_config, { onVolume }) => { await onVolume(new Uint8Array([1]), "late.epub"); },
  });
  const idleReports = () => sent.filter((message) => message.type === "RUNNER_IDLE").length;
  await ask({ type: "RUNNER_START", config: {} });
  await settle();
  await ask({ type: "RUNNER_STOP" });
  await settle();

  // The run is over, but the browser has not answered, so the document must not invite a close.
  assert.equal(idleReports(), 0);
  assert.equal((await ask({ type: "RUNNER_GET_STATUS" })).downloadsPending, true);
  intervals[0].callback();
  assert.equal(idleReports(), 0);

  downloads[0].resolve({ downloadId: 91 });
  await settle();
  assert.ok(sent.some((message) => message.type === "CANCEL_DOWNLOAD" && message.downloadId === 91));
  assert.equal(idleReports(), 1);
  assert.equal((await ask({ type: "RUNNER_GET_STATUS" })).downloadsPending, false);
});

test("a failed run is published as idle even when nobody is listening", async () => {
  const { ask, statuses } = await loadOffscreen({
    noListeners: true,
    runDownloadJob: async () => { throw new Error("job failed"); },
  });
  await ask({ type: "RUNNER_START", config: {} });
  await settle();
  assert.equal(statuses().at(-1).running, false);
});

test("the runner reports itself idle periodically so the worker can close it", async () => {
  const { ask, sent, intervals } = await loadOffscreen({
    runDownloadJob: async () => new Promise(() => {}),
  });
  assert.equal(intervals[0].delay, 30000);
  intervals[0].callback();
  assert.equal(sent.at(-1).type, "RUNNER_IDLE");

  await ask({ type: "RUNNER_START", config: {} });
  const sentBefore = sent.length;
  intervals[0].callback();
  assert.equal(sent.slice(sentBefore).some((message) => message.type === "RUNNER_IDLE"), false);
});
