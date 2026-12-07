import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

function event() {
  const listeners = [];
  return {
    addListener(listener) { listeners.push(listener); },
    emit(...args) { for (const listener of listeners) listener(...args); },
  };
}

function createPort() {
  const onMessage = event();
  const messages = [];
  return {
    messages,
    onMessage,
    onDisconnect: event(),
    postMessage(message) { messages.push(message); },
    send(message) { onMessage.emit(message); },
  };
}

async function loadOffscreen(options = {}) {
  const ports = [];
  const pagehide = event();
  const revoked = [];
  const timers = [];
  const chrome = { runtime: { connect: ({ name }) => {
    assert.equal(name, "background-runner");
    const port = options.createPort ? options.createPort() : createPort();
    ports.push(port);
    return port;
  } } };
  const sourceUrl = new URL("../../extension/offscreen.js", import.meta.url);
  const source = fs.readFileSync(sourceUrl, "utf8").replace(/^import .*;\s*$/gm, "");
  const sandbox = {
    chrome,
    window: { addEventListener: (_type, listener) => pagehide.addListener(listener) },
    URL: {
      createObjectURL: () => "blob:generated-epub",
      revokeObjectURL: (url) => revoked.push(url),
    },
    Blob,
    AbortController,
    Promise,
    Map,
    setTimeout: options.setTimeout || ((callback, delay) => {
      timers.push({ callback, delay });
      return timers.length;
    }),
    clearTimeout: options.clearTimeout || (() => {}),
    runDownloadJob: options.runDownloadJob || (async () => {}),
  };
  const internals = vm.runInNewContext(`${source}\n({ send, download, start, clearVolumes, pendingDownloads, queuedMessages })`, sandbox, {
    filename: fileURLToPath(sourceUrl),
  });
  return { chrome, ports, pagehide, revoked, timers, internals };
}

test("offscreen entry point runs a job, brokers browser downloads, and clears generated volumes", async () => {
  const runCalls = [];
  let releaseRun;
  const runGate = new Promise((resolve) => { releaseRun = resolve; });
  const { ports, pagehide, revoked } = await loadOffscreen({
    runDownloadJob: async (config, callbacks) => {
      runCalls.push(config);
      callbacks.onStatus({ countText: "1 / 1", progressPercent: 100 });
      await callbacks.onVolume(new Uint8Array([1, 2, 3]), "Example.epub");
      await runGate;
    },
  });
  const [port] = ports;

  const context = { state: { seriesId: "123", title: "Example" }, startNumber: 1 };
  port.send({ type: "START_RUN", config: { seriesId: "123" }, context });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(runCalls, [{ seriesId: "123" }]);
  const activeStatus = port.messages.find((message) => message.type === "RUNNER_STATUS").status;
  assert.equal(activeStatus.running, true);
  assert.deepEqual(activeStatus.context, context);

  const download = port.messages.find((message) => message.type === "DOWNLOAD");
  assert.equal(download.url, "blob:generated-epub");
  assert.equal(download.filename, "Example.epub");
  port.send({ type: "DOWNLOAD_RESULT", requestId: download.requestId, downloadId: 42 });
  await new Promise((resolve) => setImmediate(resolve));

  port.send({ type: "CLEAR_VOLUMES" });
  assert.deepEqual(revoked, ["blob:generated-epub"]);
  assert.equal(port.messages.some((message) => message.type === "VOLUMES_CLEARED"), true);
  releaseRun();
  await new Promise((resolve) => setImmediate(resolve));
  const statuses = port.messages.filter((message) => message.type === "RUNNER_STATUS");
  assert.equal(statuses.at(-1).status.running, false);
});

test("offscreen reconnects and flushes queued messages after a runner port disconnects", async () => {
  const { ports, timers, internals } = await loadOffscreen();
  const firstPort = ports[0];
  firstPort.onDisconnect.emit();
  assert.equal(timers[0].delay, 250);
  assert.equal(internals.send({ type: "QUEUED" }, true), false);
  timers[0].callback();
  assert.equal(ports.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(ports[1].messages)), [{ type: "QUEUED" }]);
});

test("offscreen retains queued messages when a reconnect send fails", async () => {
  let connection = 0;
  const { ports, timers, internals } = await loadOffscreen({
    createPort: () => {
      connection += 1;
      const port = createPort();
      if (connection === 2) port.postMessage = () => { throw new Error("port disconnected during reconnect"); };
      return port;
    },
  });
  ports[0].onDisconnect.emit();
  internals.send({ type: "DOWNLOAD", requestId: 7 }, true);
  timers[0].callback();
  assert.equal(ports.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(internals.queuedMessages)), [{ type: "DOWNLOAD", requestId: 7 }]);
  timers[1].callback();
  assert.equal(ports.length, 3);
  assert.deepEqual(JSON.parse(JSON.stringify(ports[2].messages)), [{ type: "DOWNLOAD", requestId: 7 }]);
  assert.deepEqual(JSON.parse(JSON.stringify(internals.queuedMessages)), []);
});

test("offscreen download requests time out and pagehide rejects pending requests", async () => {
  const { ports, pagehide, timers, internals } = await loadOffscreen();
  const timedOut = internals.download("blob:timeout", "timeout.epub");
  const timeoutRequest = ports[0].messages.find((message) => message.type === "DOWNLOAD");
  assert.equal(timers[0].delay, 120_000);
  timers[0].callback();
  await assert.rejects(timedOut, /timed out/);
  ports[0].send({ type: "DOWNLOAD_RESULT", requestId: timeoutRequest.requestId, downloadId: 73 });
  assert.deepEqual(JSON.parse(JSON.stringify(ports[0].messages.at(-1))), {
    type: "CANCEL_DOWNLOAD", downloadId: 73,
  });

  const pending = internals.download("blob:closing", "closing.epub");
  pagehide.emit();
  await assert.rejects(pending, /runner closed/);
  ports[0].onDisconnect.emit();
  assert.equal(timers.length, 2);
});

test("a timed-out download queued during disconnect is not sent after reconnect", async () => {
  const { ports, timers, internals } = await loadOffscreen();
  ports[0].onDisconnect.emit();
  const timedOut = internals.download("blob:queued-timeout", "queued-timeout.epub");
  assert.equal(internals.queuedMessages[0].type, "DOWNLOAD");
  timers[1].callback();
  await assert.rejects(timedOut, /timed out/);
  assert.deepEqual(JSON.parse(JSON.stringify(internals.queuedMessages)), []);

  timers[0].callback();
  assert.equal(ports.length, 2);
  assert.equal(ports[1].messages.some((message) => message.type === "DOWNLOAD"), false);
});

test("late results for old timed-out downloads are still cancelled after many timeouts", async () => {
  const { ports, timers, internals } = await loadOffscreen();
  const failedRequests = [];
  let oldestRequestId;
  for (let index = 0; index < 101; index += 1) {
    const request = internals.download(`blob:timeout-${index}`, `timeout-${index}.epub`);
    const message = ports[0].messages.filter((item) => item.type === "DOWNLOAD").at(-1);
    failedRequests.push(assert.rejects(request, /timed out/));
    timers[index].callback();
    if (index === 0) oldestRequestId = message.requestId;
  }
  await Promise.all(failedRequests);

  ports[0].send({ type: "DOWNLOAD_RESULT", requestId: oldestRequestId, downloadId: 731 });
  assert.deepEqual(JSON.parse(JSON.stringify(ports[0].messages.at(-1))), {
    type: "CANCEL_DOWNLOAD", downloadId: 731,
  });
});

test("offscreen handles a failed browser download response and ends the run", async () => {
  const { ports, internals } = await loadOffscreen({
    runDownloadJob: async (_config, { onVolume }) => {
      await onVolume(new Uint8Array([1]), "failed.epub");
    },
  });
  const [port] = ports;
  port.send({ type: "START_RUN", config: {}, context: {} });
  await new Promise((resolve) => setImmediate(resolve));

  const download = port.messages.find((message) => message.type === "DOWNLOAD");
  port.send({
    type: "DOWNLOAD_RESULT",
    requestId: download.requestId,
    error: "The user cancelled the download.",
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(internals.pendingDownloads.size, 0);
  assert.equal(port.messages.filter((message) => message.type === "RUNNER_STATUS").at(-1).status.running, false);
});

test("stopping during a browser download cancels it when the download ID arrives", async () => {
  const { ports, internals } = await loadOffscreen({
    runDownloadJob: async (_config, { onVolume }) => onVolume(new Uint8Array([1]), "cancelled.epub"),
  });
  const [port] = ports;
  port.send({ type: "START_RUN", config: {}, context: {} });
  await new Promise((resolve) => setImmediate(resolve));
  const request = port.messages.find((message) => message.type === "DOWNLOAD");

  port.send({ type: "STOP_RUN" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(internals.pendingDownloads.size, 0);
  assert.equal(port.messages.filter((message) => message.type === "RUNNER_STATUS").at(-1).status.running, false);

  port.send({ type: "DOWNLOAD_RESULT", requestId: request.requestId, downloadId: 91 });
  assert.deepEqual(JSON.parse(JSON.stringify(port.messages.at(-1))), { type: "CANCEL_DOWNLOAD", downloadId: 91 });
});

test("offscreen ignores duplicate starts, aborts active runs, and clears volume URLs", async () => {
  let releaseRun;
  let receivedSignal;
  const gate = new Promise((resolve) => { releaseRun = resolve; });
  const { ports, revoked } = await loadOffscreen({
    runDownloadJob: async (_config, { signal, onVolume }) => {
      receivedSignal = signal;
      await onVolume(new Uint8Array([1]), "one.epub");
      await gate;
    },
  });
  const [port] = ports;
  port.send({ type: "START_RUN", config: {}, context: {} });
  await new Promise((resolve) => setImmediate(resolve));
  port.send({ type: "START_RUN", config: { duplicate: true }, context: {} });
  port.send({ type: "STOP_RUN" });
  assert.equal(receivedSignal.aborted, true);
  port.send({ type: "CLEAR_VOLUMES" });
  assert.deepEqual(revoked, ["blob:generated-epub"]);
  const downloadRequest = port.messages.find((message) => message.type === "DOWNLOAD");
  port.send({ type: "DOWNLOAD_RESULT", requestId: downloadRequest.requestId, downloadId: 4 });
  releaseRun();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(port.messages.filter((message) => message.type === "RUNNER_STATUS").at(-1).status.running, false);
});

test("offscreen publishes a failed run as idle and recovers from a throwing port", async () => {
  const { ports, internals } = await loadOffscreen({
    runDownloadJob: async () => { throw new Error("job failed"); },
  });
  const [port] = ports;
  port.send({ type: "START_RUN", config: {}, context: {} });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(port.messages.filter((message) => message.type === "RUNNER_STATUS").at(-1).status.running, false);
  port.postMessage = () => { throw new Error("disconnected"); };
  assert.equal(internals.send({ type: "QUEUED" }, true), false);
  assert.deepEqual(JSON.parse(JSON.stringify(internals.queuedMessages)), [{ type: "QUEUED" }]);
});
