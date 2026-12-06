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

test("offscreen entry point runs a job, brokers browser downloads, and clears generated volumes", async () => {
  const port = createPort();
  const pagehide = event();
  const revoked = [];
  const runCalls = [];
  let releaseRun;
  const runGate = new Promise((resolve) => { releaseRun = resolve; });
  const chrome = { runtime: { connect: ({ name }) => {
    assert.equal(name, "background-runner");
    return port;
  } } };
  const sourceUrl = new URL("../../extension/offscreen.js", import.meta.url);
  const source = fs.readFileSync(sourceUrl, "utf8")
    .replace(/^import .*;\s*$/gm, "");
  const sandbox = {
    chrome,
    window: { addEventListener: (...args) => pagehide.addListener(...args) },
    URL: {
      createObjectURL: () => "blob:generated-epub",
      revokeObjectURL: (url) => revoked.push(url),
    },
    Blob,
    AbortController,
    Promise,
    Map,
    setTimeout,
    clearTimeout,
    runDownloadJob: async (config, callbacks) => {
      runCalls.push(config);
      callbacks.onStatus({ countText: "1 / 1", progressPercent: 100 });
      await callbacks.onVolume(new Uint8Array([1, 2, 3]), "Example.epub");
      await runGate;
    },
  };
  vm.runInNewContext(source, sandbox, { filename: fileURLToPath(sourceUrl) });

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
  releaseRun();
  await new Promise((resolve) => setImmediate(resolve));
  const statuses = port.messages.filter((message) => message.type === "RUNNER_STATUS");
  assert.equal(statuses.at(-1).status.running, false);
});
