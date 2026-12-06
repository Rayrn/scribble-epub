import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

function event() {
  const listeners = [];
  return {
    addListener(listener) { listeners.push(listener); },
    emit(...args) { for (const listener of listeners) listener(...args); },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function createPort(name) {
  const messages = [];
  const onMessage = event();
  const onDisconnect = event();
  return {
    name,
    messages,
    onMessage,
    onDisconnect,
    postMessage(message) { messages.push(message); },
    send(message) { onMessage.emit(message); },
    disconnect() { onDisconnect.emit(); },
  };
}

function createBackgroundHarness({ createDocument, closeDocument } = {}) {
  const runtimeConnect = event();
  const runner = createPort("background-runner");
  const originalRunnerPost = runner.postMessage.bind(runner);
  runner.postMessage = (message) => {
    originalRunnerPost(message);
    if (message?.type === "GET_RUNNER_STATUS") {
      queueMicrotask(() => runner.send({ type: "RUNNER_STATUS", status: { running: false, volumes: [] } }));
    }
  };
  let offscreenExists = false;
  const closeCalls = [];
  const values = {};
  const chrome = {
    runtime: {
      onInstalled: event(), onStartup: event(), onMessage: event(), onConnect: runtimeConnect,
      getURL: () => "chrome-extension://test-id/",
    },
    sidePanel: { setPanelBehavior: async () => {} },
    declarativeNetRequest: { updateSessionRules: async () => {} },
    storage: { session: {
      async get(key) { return { [key]: values[key] }; },
      async set(value) { Object.assign(values, value); },
    } },
    offscreen: {
      async hasDocument() { return offscreenExists; },
      async createDocument(options) {
        if (createDocument) await createDocument(options);
        offscreenExists = true;
        runtimeConnect.emit(runner);
      },
      async closeDocument() {
        closeCalls.push("closed");
        if (closeDocument) await closeDocument();
        offscreenExists = false;
      },
    },
    action: { setBadgeText() {}, setBadgeBackgroundColor() {}, setTitle() {} },
    downloads: { download: async () => 1 },
    cookies: { getAll: async () => [], set: async () => {} },
  };
  const source = fs.readFileSync(new URL("../../extension/background.js", import.meta.url), "utf8");
  const sandbox = { chrome, URL, Date, Promise, setTimeout, console };
  vm.runInNewContext(source, sandbox, { filename: "extension/background.js" });
  return {
    connectPanel() {
      const port = createPort("sidepanel-ui");
      runtimeConnect.emit(port);
      return port;
    },
    runner,
    closeCalls,
    values,
  };
}

const startConfig = {
  state: { mode: "chapter", seriesId: "123", title: "Example", startUrl: "https://www.scribblehub.com/read/example/chapter/1/" },
  startNumber: 1, totalToGrab: 10, chunkSize: 10,
};

async function until(predicate) {
  for (let i = 0; i < 30; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.fail("Condition was not reached in time");
}

test("background runner keeps an active run alive after the side panel disconnects", async () => {
  const harness = createBackgroundHarness();
  const panel = harness.connectPanel();
  await new Promise((resolve) => setImmediate(resolve));
  panel.send({ type: "START_RUN", config: startConfig });
  await until(() => harness.runner.messages.some((message) => message.type === "START_RUN"));

  harness.runner.send({ type: "RUNNER_STATUS", status: { running: true, countText: "1 / 10" } });
  panel.disconnect();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(harness.closeCalls, []);
  assert.equal(harness.values.backgroundRunnerStatus.running, true);

  harness.runner.send({ type: "RUNNER_STATUS", status: { running: false, countText: "10 / 10" } });
  await until(() => harness.closeCalls.length === 1);
  assert.equal(harness.values.backgroundRunnerStatus.running, false);
});

test("Stop cancels a pending runner start before it is dispatched", async () => {
  const createGate = deferred();
  let createStarted = false;
  const harness = createBackgroundHarness({
    createDocument: async () => { createStarted = true; await createGate.promise; },
  });
  const panel = harness.connectPanel();
  await new Promise((resolve) => setImmediate(resolve));
  panel.send({ type: "START_RUN", config: startConfig });
  await until(() => createStarted);
  panel.send({ type: "STOP_RUN" });
  createGate.resolve();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(harness.runner.messages.some((message) => message.type === "START_RUN"), false);
  assert.equal(harness.values.backgroundRunnerStatus.running, false);
  assert.equal(harness.values.backgroundRunnerStatus.detail, "Background start cancelled.");
});

test("the runner's initial idle handshake cannot cancel a pending start after panel close", async () => {
  const createGate = deferred();
  let createStarted = false;
  const harness = createBackgroundHarness({
    createDocument: async () => { createStarted = true; await createGate.promise; },
  });
  const panel = harness.connectPanel();
  await new Promise((resolve) => setImmediate(resolve));
  panel.send({ type: "START_RUN", config: startConfig });
  await until(() => createStarted);
  panel.disconnect();
  createGate.resolve();

  await until(() => harness.runner.messages.some((message) => message.type === "START_RUN"));
  assert.equal(harness.values.backgroundRunnerStatus.running, true);
  assert.deepEqual(harness.closeCalls, []);
});

test("background runner rejects overlapping start requests", async () => {
  const harness = createBackgroundHarness();
  const panel = harness.connectPanel();
  await new Promise((resolve) => setImmediate(resolve));
  panel.send({ type: "START_RUN", config: startConfig });
  panel.send({ type: "START_RUN", config: startConfig });
  await until(() => panel.messages.some((message) => message.type === "CONTROL_ERROR"));
  await until(() => harness.runner.messages.some((message) => message.type === "START_RUN"));

  assert.equal(harness.runner.messages.filter((message) => message.type === "START_RUN").length, 1);
  assert.equal(panel.messages.find((message) => message.type === "CONTROL_ERROR").message, "A background download is already running.");
});

test("panel reconnect during offscreen teardown receives cleared volume URLs", async () => {
  const closeGate = deferred();
  let closeStarted = false;
  const harness = createBackgroundHarness({
    closeDocument: async () => { closeStarted = true; await closeGate.promise; },
  });
  const firstPanel = harness.connectPanel();
  await new Promise((resolve) => setImmediate(resolve));
  firstPanel.send({ type: "START_RUN", config: startConfig });
  await until(() => harness.runner.messages.some((message) => message.type === "START_RUN"));
  harness.runner.send({ type: "RUNNER_STATUS", status: { running: true, volumes: [{ filename: "Book.epub", url: "blob:stale" }] } });
  firstPanel.disconnect();
  harness.runner.send({ type: "RUNNER_STATUS", status: { running: false, volumes: [{ filename: "Book.epub", url: "blob:stale" }] } });
  await until(() => closeStarted);

  const reopenedPanel = harness.connectPanel();
  await new Promise((resolve) => setImmediate(resolve));
  closeGate.resolve();
  await until(() => reopenedPanel.messages.some((message) => message.type === "RUNNER_STATUS" && message.status.volumes?.length === 0));

  assert.equal(harness.values.backgroundRunnerStatus.volumes.length, 0);
});
