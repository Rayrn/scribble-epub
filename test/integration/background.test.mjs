import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { RUN_CONFIG_KEYS, RUN_STATE_KEYS } from "../../extension/lib/run-context.js";

function event() {
  const listeners = [];
  return {
    listeners,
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

function createBackgroundHarness({ createDocument, closeDocument, cookies = [], downloadError = null, downloadGate = null, dnrError = null, storageGet, now = () => Date.now() } = {}) {
  const runtimeConnect = event();
  const runtimeMessage = event();
  const runtimeInstalled = event();
  const runtimeStartup = event();
  const runner = createPort("background-runner");
  const originalRunnerPost = runner.postMessage.bind(runner);
  runner.postMessage = (message) => {
    originalRunnerPost(message);
    if (message?.type === "GET_RUNNER_STATUS") {
      queueMicrotask(() => runner.send({ type: "RUNNER_STATUS", status: { running: false, volumes: [] } }));
    } else if (message?.type === "CLEAR_VOLUMES") {
      queueMicrotask(() => {
        runner.send({ type: "RUNNER_STATUS", status: { running: false, volumes: [] } });
        runner.send({ type: "VOLUMES_CLEARED" });
      });
    }
  };
  let offscreenExists = false;
  const closeCalls = [];
  const sessionRuleCalls = [];
  const downloads = [];
  const cancelledDownloads = [];
  const copiedCookies = [];
  const badgeCalls = [];
  const panelBehaviorCalls = [];
  const values = {};
  const chrome = {
    runtime: {
      onInstalled: runtimeInstalled, onStartup: runtimeStartup, onMessage: runtimeMessage, onConnect: runtimeConnect,
      getURL: () => "chrome-extension://test-id/",
    },
    sidePanel: { setPanelBehavior: async (value) => panelBehaviorCalls.push(value) },
    declarativeNetRequest: { updateSessionRules: async (value) => {
      sessionRuleCalls.push(value);
      if (dnrError) throw dnrError;
    } },
    storage: { session: {
      async get(key) { return storageGet ? storageGet(key, values) : { [key]: values[key] }; },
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
    action: {
      setBadgeText: (value) => badgeCalls.push(["text", value]),
      setBadgeBackgroundColor: (value) => badgeCalls.push(["color", value]),
      setTitle: (value) => badgeCalls.push(["title", value]),
    },
    downloads: {
      download: async (value) => {
        downloads.push(value);
        if (downloadGate) await downloadGate;
        if (downloadError) throw downloadError;
        return 42;
      },
      cancel: async (id) => cancelledDownloads.push(id),
    },
    cookies: {
      getAll: async () => cookies,
      set: async (cookie) => copiedCookies.push(cookie),
    },
  };
  const sourceUrl = new URL("../../extension/background.js", import.meta.url);
  const source = fs.readFileSync(sourceUrl, "utf8").replace(/^import[\s\S]*?;\s*/gm, "");
  const sandbox = { chrome, URL, Date: { now }, Promise, setTimeout, console, RUN_CONFIG_KEYS, RUN_STATE_KEYS };
  vm.runInNewContext(source, sandbox, { filename: fileURLToPath(sourceUrl) });
  return {
    connectPanel() {
      const port = createPort("sidepanel-ui");
      runtimeConnect.emit(port);
      return port;
    },
    connectRunner(port = runner) { runtimeConnect.emit(port); },
    setDocumentOpen(value) { offscreenExists = value; },
    runner,
    closeCalls,
    values,
    chrome,
    sessionRuleCalls,
    downloads,
    cancelledDownloads,
    copiedCookies,
    badgeCalls,
    panelBehaviorCalls,
    runtimeInstalled,
    runtimeStartup,
    runtimeMessage,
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
  await until(() => panel.messages.some((message) => message.type === "RUNNER_STATUS" && message.status.running));
  panel.disconnect();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(harness.closeCalls, []);
  assert.equal(harness.values.backgroundRunnerStatus.running, true);

  harness.runner.send({ type: "RUNNER_STATUS", status: { running: false, countText: "10 / 10" } });
  await until(() => harness.closeCalls.length === 1);
  assert.equal(harness.values.backgroundRunnerStatus.running, false);
});

test("Stop is forwarded when the offscreen runner reconnects", async () => {
  const harness = createBackgroundHarness();
  const panel = harness.connectPanel();
  await new Promise((resolve) => setImmediate(resolve));
  panel.send({ type: "START_RUN", config: startConfig });
  await until(() => harness.runner.messages.some((message) => message.type === "START_RUN"));
  harness.runner.send({ type: "RUNNER_STATUS", status: { running: true, volumes: [] } });
  harness.runner.disconnect();

  panel.send({ type: "STOP_RUN" });
  await until(() => harness.values.backgroundRunnerStopPending === true);
  const previousMessageCount = harness.runner.messages.length;
  harness.connectRunner();
  await until(() => harness.runner.messages.slice(previousMessageCount).some((message) => message.type === "STOP_RUN"));

  assert.equal(harness.runner.messages.slice(previousMessageCount)[0].type, "STOP_RUN");
  await until(() => harness.values.backgroundRunnerStopPending === false);
});

test("Stop during worker restoration is retained and forwarded after the runner reconnects", async () => {
  const statusGate = deferred();
  const stopGate = deferred();
  const harness = createBackgroundHarness({
    storageGet: async (key, values) => {
      const storedValue = values[key];
      if (key === "backgroundRunnerStatus") await statusGate.promise;
      if (key === "backgroundRunnerStopPending") await stopGate.promise;
      return { [key]: storedValue };
    },
  });
  harness.values.backgroundRunnerStatus = { running: true, volumes: [] };
  const panel = harness.connectPanel();
  harness.connectRunner();
  panel.send({ type: "STOP_RUN" });
  await until(() => harness.values.backgroundRunnerStopPending === true);

  statusGate.resolve();
  stopGate.resolve();
  await until(() => harness.runner.messages.some((message) => message.type === "STOP_RUN"));
});

test("a fresh runner status received during storage restoration wins over the stale snapshot", async () => {
  const statusGate = deferred();
  const harness = createBackgroundHarness({
    storageGet: async (key, values) => {
      const storedValue = values[key];
      if (key === "backgroundRunnerStatus") await statusGate.promise;
      return { [key]: storedValue };
    },
  });
  harness.values.backgroundRunnerStatus = { running: true, detail: "stale", volumes: [] };
  const panel = harness.connectPanel();
  harness.connectRunner();
  harness.runner.send({ type: "RUNNER_STATUS", status: { running: false, detail: "current", volumes: [] } });
  statusGate.resolve();
  await until(() => panel.messages.some((message) => message.type === "RUNNER_STATUS"));

  assert.equal(harness.values.backgroundRunnerStatus.running, false);
  assert.equal(harness.values.backgroundRunnerStatus.detail, "current");
});

test("a stale stop marker is cleared when no offscreen runner remains", async () => {
  const harness = createBackgroundHarness();
  harness.values.backgroundRunnerStopPending = true;
  const panel = harness.connectPanel();
  await new Promise((resolve) => setImmediate(resolve));
  panel.send({ type: "START_RUN", config: startConfig });

  await until(() => harness.runner.messages.some((message) => message.type === "START_RUN"));
  assert.equal(harness.values.backgroundRunnerStopPending, false);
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

test("Stop cancels a start while the stored update lock is being restored", async () => {
  const restoreGate = deferred();
  const harness = createBackgroundHarness({
    storageGet: async (key, values) => {
      if (key === "extensionUpdateLock") await restoreGate.promise;
      return { [key]: values[key] };
    },
  });
  const panel = harness.connectPanel();
  panel.send({ type: "START_RUN", config: startConfig });
  await new Promise((resolve) => setImmediate(resolve));
  panel.send({ type: "STOP_RUN" });
  restoreGate.resolve();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(harness.runner.messages.some((message) => message.type === "START_RUN"), false);
  assert.equal(harness.values.backgroundRunnerStatus?.running, undefined);
});

test("a failed cancelled start cannot roll back a newer pending start", async () => {
  const firstCreateGate = deferred();
  let createCalls = 0;
  const harness = createBackgroundHarness({
    createDocument: async () => {
      createCalls += 1;
      if (createCalls === 1) {
        await firstCreateGate.promise;
        throw new Error("The first runner creation failed.");
      }
    },
  });
  const panel = harness.connectPanel();
  await new Promise((resolve) => setImmediate(resolve));

  panel.send({ type: "START_RUN", config: startConfig });
  await until(() => createCalls === 1);
  panel.send({ type: "STOP_RUN" });
  panel.send({ type: "START_RUN", config: { ...startConfig, totalToGrab: 20 } });
  await new Promise((resolve) => setImmediate(resolve));
  firstCreateGate.resolve();

  await until(() => harness.runner.messages.some((message) => message.type === "START_RUN"));
  assert.equal(createCalls, 2);
  assert.equal(harness.values.backgroundRunnerStatus.running, true);
  assert.equal(
    harness.runner.messages.filter((message) => message.type === "START_RUN").length,
    1,
  );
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

test("a matching terminal status clears a pending start when its running handshake was lost", async () => {
  const harness = createBackgroundHarness();
  const panel = harness.connectPanel();
  await new Promise((resolve) => setImmediate(resolve));
  panel.send({ type: "START_RUN", config: startConfig });
  await until(() => harness.runner.messages.some((message) => message.type === "START_RUN"));
  const dispatchedContext = harness.runner.messages.find((message) => message.type === "START_RUN").context;

  // Simulate losing the initial running status: the run finishes while the worker has no runner port.
  harness.runner.disconnect();
  const reconnectedRunner = createPort("background-runner");
  harness.connectRunner(reconnectedRunner);
  await until(() => reconnectedRunner.messages.some((message) => message.type === "GET_RUNNER_STATUS"));
  reconnectedRunner.send({
    type: "RUNNER_STATUS",
    status: { running: false, detail: "Stale", volumes: [], context: { runId: "previous-run" } },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(harness.values.backgroundRunnerStatus.running, true);

  reconnectedRunner.send({
    type: "RUNNER_STATUS",
    status: { running: false, detail: "Finished", volumes: [], context: dispatchedContext },
  });
  await until(() => harness.values.backgroundRunnerStatus?.detail === "Finished");

  panel.send({ type: "START_RUN", config: { ...startConfig, totalToGrab: 20 } });
  await until(() => reconnectedRunner.messages.filter((message) => message.type === "START_RUN").length === 1);
  assert.equal(harness.values.backgroundRunnerStatus.running, true);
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

test("an extension update lock prevents a second panel from starting a download", async () => {
  const harness = createBackgroundHarness();
  const updatingPanel = harness.connectPanel();
  const secondPanel = harness.connectPanel();
  await new Promise((resolve) => setImmediate(resolve));

  updatingPanel.send({ type: "UPDATE_LOCK_START", requestId: 1, lockId: "update-a" });
  await until(() => updatingPanel.messages.some((message) => message.type === "UPDATE_LOCK_RESULT"));
  assert.equal(updatingPanel.messages.find((message) => message.type === "UPDATE_LOCK_RESULT").acquired, true);
  await until(() => secondPanel.messages.some((message) => message.type === "UPDATE_LOCK_STATUS" && message.inProgress));

  secondPanel.send({ type: "START_RUN", config: startConfig });
  await until(() => secondPanel.messages.some((message) => message.type === "CONTROL_ERROR"));
  assert.equal(harness.runner.messages.some((message) => message.type === "START_RUN"), false);

  updatingPanel.send({ type: "UPDATE_LOCK_END", lockId: "update-a" });
  await until(() => secondPanel.messages.some((message) => message.type === "UPDATE_LOCK_STATUS" && !message.inProgress));
  secondPanel.send({ type: "START_RUN", config: startConfig });
  await until(() => harness.runner.messages.some((message) => message.type === "START_RUN"));
});

test("a disconnected panel cannot interrupt lock persistence or prevent other panels receiving status", async () => {
  const harness = createBackgroundHarness();
  const disconnectedPanel = harness.connectPanel();
  const activePanel = harness.connectPanel();
  await until(() => disconnectedPanel.messages.some((message) => message.type === "UPDATE_LOCK_STATUS"));
  await until(() => activePanel.messages.some((message) => message.type === "UPDATE_LOCK_STATUS"));
  disconnectedPanel.postMessage = () => { throw new Error("Attempting to use a disconnected port object"); };

  activePanel.send({ type: "UPDATE_LOCK_START", requestId: 1, lockId: "update-a" });
  await until(() => activePanel.messages.some((message) => message.type === "UPDATE_LOCK_RESULT"));

  assert.equal(activePanel.messages.find((message) => message.type === "UPDATE_LOCK_RESULT").acquired, true);
  assert.equal(harness.values.extensionUpdateLock.id, "update-a");
  assert.equal(activePanel.messages.filter((message) => message.type === "UPDATE_LOCK_STATUS").at(-1).inProgress, true);

});

test("a later stale update-lock restoration cannot overwrite an acquired lock", async () => {
  let lockReads = 0;
  const harness = createBackgroundHarness({
    storageGet: async (key, values) => {
      if (key === "extensionUpdateLock") {
        lockReads += 1;
        if (lockReads > 1) return { extensionUpdateLock: null };
      }
      return { [key]: values[key] };
    },
  });
  const firstPanel = harness.connectPanel();
  await until(() => firstPanel.messages.some((message) => message.type === "UPDATE_LOCK_STATUS"));
  firstPanel.send({ type: "UPDATE_LOCK_START", requestId: 1, lockId: "update-a" });
  await until(() => firstPanel.messages.some((message) => message.type === "UPDATE_LOCK_RESULT"));
  assert.equal(firstPanel.messages.find((message) => message.type === "UPDATE_LOCK_RESULT").acquired, true);

  const secondPanel = harness.connectPanel();
  await until(() => secondPanel.messages.some((message) => message.type === "UPDATE_LOCK_STATUS"));
  secondPanel.send({ type: "UPDATE_LOCK_START", requestId: 2, lockId: "update-b" });
  await until(() => secondPanel.messages.some((message) => message.type === "UPDATE_LOCK_RESULT"));

  assert.equal(lockReads, 1);
  assert.equal(secondPanel.messages.find((message) => message.type === "UPDATE_LOCK_RESULT").acquired, false);
  assert.equal(harness.values.extensionUpdateLock.id, "update-a");
});

test("update locks renew during long operations and release waits for lock restoration", async () => {
  let finishRead;
  let now = Date.now();
  const readGate = new Promise((resolve) => { finishRead = resolve; });
  const harness = createBackgroundHarness({
    now: () => now,
    storageGet: async (key, values) => {
      await readGate;
      return { [key]: values[key] };
    },
  });
  harness.values.extensionUpdateLock = { id: "lease", expiresAt: now + 120_000 };
  const panel = harness.connectPanel();
  panel.send({ type: "UPDATE_LOCK_END", lockId: "lease" });
  finishRead();
  await until(() => harness.values.extensionUpdateLock === null);

  panel.send({ type: "UPDATE_LOCK_START", requestId: 9, lockId: "lease" });
  await until(() => panel.messages.some((message) => message.type === "UPDATE_LOCK_RESULT"));
  assert.equal(harness.values.extensionUpdateLock.id, "lease");
  const initialExpiry = harness.values.extensionUpdateLock.expiresAt;

  now += 1;
  panel.send({ type: "UPDATE_LOCK_RENEW", lockId: "lease" });
  await until(() => panel.messages.filter((message) => message.type === "UPDATE_LOCK_STATUS" && message.inProgress).at(-1)?.expiresAt > initialExpiry);
  assert.ok(harness.values.extensionUpdateLock.expiresAt > initialExpiry);

  panel.send({ type: "UPDATE_LOCK_END", lockId: "lease" });
  await until(() => harness.values.extensionUpdateLock === null);
});

test("an expired update lock is cleared and broadcast after worker restoration", async () => {
  const harness = createBackgroundHarness();
  harness.values.extensionUpdateLock = { id: "abandoned", expiresAt: Date.now() - 1 };
  const panel = harness.connectPanel();
  await until(() => panel.messages.some((message) => message.type === "UPDATE_LOCK_STATUS" && !message.inProgress));
  assert.equal(harness.values.extensionUpdateLock, null);
});

test("an update lock that expires after restoration no longer blocks a run", async () => {
  let now = 10_000;
  const harness = createBackgroundHarness({ now: () => now });
  harness.values.extensionUpdateLock = { id: "abandoned", expiresAt: now + 100 };
  const panel = harness.connectPanel();
  await until(() => panel.messages.some((message) => message.type === "UPDATE_LOCK_STATUS" && message.inProgress));

  now += 101;
  panel.send({ type: "START_RUN", config: startConfig });
  await until(() => harness.runner.messages.some((message) => message.type === "START_RUN"));

  assert.equal(harness.values.extensionUpdateLock, null);
  assert.equal(panel.messages.filter((message) => message.type === "UPDATE_LOCK_STATUS").at(-1).inProgress, false);
});

test("panel cleanup waits for restored runner state before closing the offscreen document", async () => {
  const restoreGate = deferred();
  let restoreStarted = false;
  const harness = createBackgroundHarness({
    storageGet: async (key, values) => {
      if (key === "backgroundRunnerStatus") {
        restoreStarted = true;
        await restoreGate.promise;
      }
      return { [key]: values[key] };
    },
  });
  harness.values.backgroundRunnerStatus = { running: true, volumes: [] };
  harness.setDocumentOpen(true);

  const panel = harness.connectPanel();
  await until(() => restoreStarted);
  panel.disconnect();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(harness.closeCalls, []);

  restoreGate.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(harness.closeCalls, []);
  assert.equal(harness.values.backgroundRunnerStatus.running, true);
});

test("clearing generated volumes survives runner disconnect and is replayed on reconnect", async () => {
  const harness = createBackgroundHarness();
  harness.values.backgroundRunnerStatus = {
    running: false,
    volumes: [{ filename: "Old.epub", url: "blob:old" }],
  };
  const panel = harness.connectPanel();
  await until(() => panel.messages.some((message) => message.type === "RUNNER_STATUS"));
  harness.runner.disconnect();

  panel.send({ type: "CLEAR_VOLUMES" });
  await until(() => harness.values.backgroundRunnerVolumeClearPending === true);
  assert.deepEqual(JSON.parse(JSON.stringify(harness.values.backgroundRunnerStatus.volumes)), []);

  const reconnectedRunner = createPort("background-runner");
  harness.connectRunner(reconnectedRunner);
  await until(() => reconnectedRunner.messages.some((message) => message.type === "GET_RUNNER_STATUS"));
  assert.deepEqual(reconnectedRunner.messages.map((message) => message.type), ["CLEAR_VOLUMES", "GET_RUNNER_STATUS"]);

  reconnectedRunner.send({ type: "VOLUMES_CLEARED" });
  await until(() => harness.values.backgroundRunnerVolumeClearPending === false);
});

test("a new run waits for a pending volume clear to finish before dispatch", async () => {
  const harness = createBackgroundHarness();
  harness.values.backgroundRunnerStatus = { running: false, volumes: [{ filename: "Old.epub", url: "blob:old" }] };
  harness.values.backgroundRunnerVolumeClearPending = true;
  harness.setDocumentOpen(true);
  const panel = harness.connectPanel();
  const reconnectedRunner = createPort("background-runner");
  harness.connectRunner(reconnectedRunner);
  await until(() => reconnectedRunner.messages.some((message) => message.type === "GET_RUNNER_STATUS"));

  panel.send({ type: "START_RUN", config: startConfig });
  await until(() => reconnectedRunner.messages.some((message) => message.type === "CLEAR_VOLUMES"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reconnectedRunner.messages.some((message) => message.type === "START_RUN"), false);

  reconnectedRunner.send({ type: "VOLUMES_CLEARED" });
  await until(() => reconnectedRunner.messages.some((message) => message.type === "START_RUN"));
});

test("persisted runner context retains all settings needed to restore the panel", async () => {
  const harness = createBackgroundHarness();
  const panel = harness.connectPanel();
  await new Promise((resolve) => setImmediate(resolve));
  const config = {
    ...startConfig,
    delaySeconds: 3.5,
    manualBreaks: [96, 199],
    skipUrls: ["https://www.scribblehub.com/read/example/chapter/12/"],
    options: { removeAuthorNotes: false, cleanDividers: false, flattenTables: true, includeCover: false },
    state: {
      ...startConfig.state,
      tocEntries: [{ url: "https://www.scribblehub.com/read/example/chapter/1/", title: "Chapter 1" }],
    },
  };
  panel.send({ type: "START_RUN", config });
  await until(() => harness.runner.messages.some((message) => message.type === "START_RUN"));

  const context = harness.values.backgroundRunnerStatus.context;
  assert.deepEqual(context.state.tocEntries, config.state.tocEntries);
  assert.equal(context.delaySeconds, 3.5);
  assert.deepEqual(JSON.parse(JSON.stringify(context.options)), config.options);
  assert.equal(context.chunkSize, 10);
  assert.deepEqual(JSON.parse(JSON.stringify(context.manualBreaks)), config.manualBreaks);
  assert.deepEqual(JSON.parse(JSON.stringify(context.skipUrls)), config.skipUrls);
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

test("install and startup initialise the side panel, remove stale rules, clear locks, and set the idle badge", async () => {
  const harness = createBackgroundHarness();
  harness.values.extensionUpdateLock = { id: "stale", expiresAt: Date.now() + 60_000 };
  harness.values.backgroundRunnerStopPending = true;

  harness.runtimeInstalled.emit();
  await until(() => harness.values.extensionUpdateLock === null);
  assert.equal(harness.values.backgroundRunnerStopPending, false);
  harness.runtimeStartup.emit();
  await until(() => harness.panelBehaviorCalls.length === 2 && harness.sessionRuleCalls.length === 2);

  assert.deepEqual(JSON.parse(JSON.stringify(harness.panelBehaviorCalls)), [
    { openPanelOnActionClick: true },
    { openPanelOnActionClick: true },
  ]);
  assert.deepEqual(JSON.parse(JSON.stringify(harness.sessionRuleCalls)), [
    { removeRuleIds: [7701] },
    { removeRuleIds: [7701] },
  ]);
  assert.equal(harness.badgeCalls.filter(([kind]) => kind === "text").length, 1);
  assert.ok(harness.badgeCalls.every(([kind, value]) => kind !== "text" || value.text === ""));
});

test("fetcher header messages install scoped navigation headers and clear them", async () => {
  const harness = createBackgroundHarness();
  const invoke = (message) => new Promise((resolve) => {
    const listener = harness.runtimeMessage.listeners[0];
    assert.equal(listener(message, {}, resolve), true);
  });

  assert.deepEqual(JSON.parse(JSON.stringify(await invoke({
    type: "FETCHER_SET_HEADERS",
    refererUrl: "https://www.scribblehub.com/read/story/chapter/2/",
  }))), { ok: true });
  const addRules = harness.sessionRuleCalls[0];
  assert.deepEqual(JSON.parse(JSON.stringify(addRules.removeRuleIds)), [7701]);
  assert.equal(addRules.addRules[0].condition.initiatorDomains[0], "test-id");
  assert.equal(addRules.addRules[0].condition.urlFilter, "*://*.scribblehub.com/*");
  assert.deepEqual(JSON.parse(JSON.stringify(addRules.addRules[0].action.requestHeaders[0])), {
    header: "referer", operation: "set", value: "https://www.scribblehub.com/read/story/chapter/2/",
  });
  assert.deepEqual(JSON.parse(JSON.stringify(await invoke({ type: "FETCHER_CLEAR_HEADERS" }))), { ok: true });
  assert.deepEqual(JSON.parse(JSON.stringify(harness.sessionRuleCalls[1])), { removeRuleIds: [7701] });
});

test("fetcher header messages surface browser API errors", async () => {
  const harness = createBackgroundHarness({ dnrError: new Error("permission denied") });
  const invoke = (message) => new Promise((resolve) => {
    const listener = harness.runtimeMessage.listeners[0];
    assert.equal(listener(message, {}, resolve), true);
  });

  assert.deepEqual(JSON.parse(JSON.stringify(await invoke({ type: "FETCHER_SET_HEADERS" }))), { error: "permission denied" });
  assert.deepEqual(JSON.parse(JSON.stringify(await invoke({ type: "FETCHER_CLEAR_HEADERS" }))), { error: "permission denied" });
});

test("partitioned Scribble Hub cookies are copied into the extension cookie store", async () => {
  const harness = createBackgroundHarness({ cookies: [
    {
      domain: ".scribblehub.com", name: "session", value: "abc", path: "/", secure: true,
      httpOnly: true, sameSite: "lax", expirationDate: 123, storeId: "0", partitionKey: { topLevelSite: "https://example.com" },
    },
    { domain: "scribblehub.com", name: "unpartitioned", value: "ignored", path: "/", partitionKey: null },
  ] });
  const response = await new Promise((resolve) => {
    const listener = harness.runtimeMessage.listeners[0];
    assert.equal(listener({ type: "FETCHER_SYNC_COOKIES" }, {}, resolve), true);
  });

  assert.deepEqual(JSON.parse(JSON.stringify(response)), { ok: true });
  assert.deepEqual(JSON.parse(JSON.stringify(harness.copiedCookies)), [{
    domain: ".scribblehub.com",
    url: "https://scribblehub.com/",
    name: "session",
    value: "abc",
    path: "/",
    secure: true,
    httpOnly: true,
    sameSite: "lax",
    expirationDate: 123,
    storeId: "0",
  }]);
});

test("background runner downloads return browser IDs and report failures", async () => {
  const harness = createBackgroundHarness();
  const runner = harness.runner;
  harness.connectRunner();
  await until(() => runner.messages.some((message) => message.type === "GET_RUNNER_STATUS"));
  runner.send({ type: "DOWNLOAD", requestId: 4, url: "blob:epub", filename: "Book.epub", saveAs: false });
  await until(() => runner.messages.some((message) => message.type === "DOWNLOAD_RESULT"));
  assert.deepEqual(JSON.parse(JSON.stringify(harness.downloads)), [{ url: "blob:epub", filename: "Book.epub", saveAs: false }]);
  assert.deepEqual(JSON.parse(JSON.stringify(runner.messages.find((message) => message.type === "DOWNLOAD_RESULT"))), {
    type: "DOWNLOAD_RESULT", requestId: 4, downloadId: 42,
  });

  const failed = createBackgroundHarness({ downloadError: new Error("download denied") });
  failed.connectRunner();
  await until(() => failed.runner.messages.some((message) => message.type === "GET_RUNNER_STATUS"));
  failed.runner.send({ type: "DOWNLOAD", requestId: 5, url: "blob:epub", filename: "Book.epub" });
  await until(() => failed.runner.messages.some((message) => message.type === "DOWNLOAD_RESULT"));
  assert.deepEqual(JSON.parse(JSON.stringify(failed.runner.messages.find((message) => message.type === "DOWNLOAD_RESULT"))), {
    type: "DOWNLOAD_RESULT", requestId: 5, error: "download denied",
  });
});

test("late offscreen download responses cancel the browser download", async () => {
  const harness = createBackgroundHarness();
  harness.connectRunner();
  await until(() => harness.runner.messages.some((message) => message.type === "GET_RUNNER_STATUS"));
  harness.runner.send({ type: "CANCEL_DOWNLOAD", downloadId: 73 });
  await until(() => harness.cancelledDownloads.length === 1);
  assert.deepEqual(harness.cancelledDownloads, [73]);
});

test("a download completing after runner reconnect is cancelled instead of becoming stale", async () => {
  const downloadGate = deferred();
  const harness = createBackgroundHarness({ downloadGate: downloadGate.promise });
  const disconnectedRunner = harness.runner;
  harness.connectRunner(disconnectedRunner);
  await until(() => disconnectedRunner.messages.some((message) => message.type === "GET_RUNNER_STATUS"));
  disconnectedRunner.send({ type: "DOWNLOAD", requestId: 88, url: "blob:late", filename: "Late.epub" });
  await until(() => harness.downloads.length === 1);
  disconnectedRunner.disconnect();

  const reconnectedRunner = createPort("background-runner");
  harness.connectRunner(reconnectedRunner);
  downloadGate.resolve();
  await until(() => harness.cancelledDownloads.length === 1);

  assert.deepEqual(harness.cancelledDownloads, [42]);
  assert.deepEqual(JSON.parse(JSON.stringify(reconnectedRunner.messages.find((message) => message.type === "DOWNLOAD_RESULT"))), {
    type: "DOWNLOAD_RESULT", requestId: 88,
    error: "The background runner reconnected before the download was confirmed.",
  });
});
