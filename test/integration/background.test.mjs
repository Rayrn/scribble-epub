import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

function event() {
  const listeners = [];
  return {
    listeners,
    addListener(listener) { listeners.push(listener); },
    emit(...args) { for (const listener of listeners) listener(...args); },
  };
}

const plain = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

/**
 * Load the service worker with a fake browser. `runner(message)` plays the offscreen runner:
 * it answers RUNNER_* messages while the document exists, and returning undefined means it
 * did not answer (for example, it is still loading).
 */
function createBackgroundHarness({
  runner = (message) => (message.type === "RUNNER_GET_STATUS" ? { running: false } : { ok: true }),
  panels = [],
  createDocument, cookies = [], downloadError = null, dnrError = null, storageGet, now = () => Date.now(),
} = {}) {
  const runtimeMessage = event();
  const runtimeInstalled = event();
  const runtimeStartup = event();
  let offscreenExists = false;
  const createCalls = [];
  const closeCalls = [];
  const runnerMessages = [];
  const broadcasts = [];
  const sessionRuleCalls = [];
  const downloads = [];
  const cancelledDownloads = [];
  const copiedCookies = [];
  const badgeCalls = [];
  const panelBehaviorCalls = [];
  const values = {};
  const chrome = {
    runtime: {
      onInstalled: runtimeInstalled, onStartup: runtimeStartup, onMessage: runtimeMessage,
      getURL: () => "chrome-extension://test-id/",
      getContexts: async ({ contextTypes }) => (contextTypes.includes("SIDE_PANEL") ? panels : []),
      async sendMessage(message) {
        if (message.type.startsWith("RUNNER_")) {
          runnerMessages.push(message);
          const reply = offscreenExists ? await runner(message) : undefined;
          if (reply === undefined) throw new Error("Could not establish connection. Receiving end does not exist.");
          return reply;
        }
        broadcasts.push(message);
        return undefined;
      },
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
        createCalls.push(options);
        if (createDocument) await createDocument(options);
        offscreenExists = true;
      },
      async closeDocument() {
        closeCalls.push("closed");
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
  const source = fs.readFileSync(sourceUrl, "utf8");
  // Retries wait 100ms in Chrome; run them on the next tick here.
  const sandbox = { chrome, URL, Date: { now }, Promise, setTimeout: (callback) => setTimeout(callback, 0), console };
  vm.runInNewContext(source, sandbox, { filename: fileURLToPath(sourceUrl) });

  /** Deliver a message as chrome.runtime would; resolves to the reply, or undefined if unanswered. */
  function invoke(message) {
    return new Promise((resolve) => {
      const answers = runtimeMessage.listeners[0](message, {}, (reply) => resolve(plain(reply)));
      if (answers !== true) resolve(undefined);
    });
  }
  return {
    invoke,
    setDocumentOpen(value) { offscreenExists = value; },
    isDocumentOpen: () => offscreenExists,
    createCalls,
    closeCalls,
    runnerMessages,
    broadcasts,
    values,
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

const lockStatuses = (harness) => harness.broadcasts.filter((message) => message.type === "UPDATE_LOCK_STATUS");

test("install and startup initialise the side panel, remove stale rules, clear locks, and set the idle badge", async () => {
  const harness = createBackgroundHarness();
  harness.values.extensionUpdateLock = { id: "stale", expiresAt: Date.now() + 60_000 };

  harness.runtimeInstalled.emit();
  await until(() => harness.values.extensionUpdateLock === null);
  harness.runtimeStartup.emit();
  await until(() => harness.panelBehaviorCalls.length === 2 && harness.sessionRuleCalls.length === 2);

  assert.deepEqual(plain(harness.panelBehaviorCalls), [
    { openPanelOnActionClick: true },
    { openPanelOnActionClick: true },
  ]);
  assert.deepEqual(plain(harness.sessionRuleCalls), [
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


test("starting a run opens one runner document and forwards the configuration", async () => {
  const harness = createBackgroundHarness({
    runner: (message) => (message.type === "RUNNER_START" ? { ok: true, status: { running: true } } : { running: false }),
  });
  const [first, second] = await Promise.all([
    harness.invoke({ type: "START_RUN", config: startConfig }),
    harness.invoke({ type: "START_RUN", config: startConfig }),
  ]);
  assert.deepEqual(first, { ok: true, status: { running: true } });
  assert.deepEqual(second, { ok: true, status: { running: true } });
  assert.equal(harness.createCalls.length, 1);
  assert.deepEqual(plain(harness.createCalls[0].reasons), ["DOM_PARSER", "BLOBS"]);
  assert.deepEqual(plain(harness.runnerMessages[0]), { type: "RUNNER_START", config: startConfig });
});

test("a start retries until a newly created runner answers, and reports one that never does", async () => {
  let attempts = 0;
  const harness = createBackgroundHarness({ runner: () => (++attempts < 3 ? undefined : { ok: true }) });
  assert.deepEqual(await harness.invoke({ type: "START_RUN", config: startConfig }), { ok: true });
  assert.equal(attempts, 3);

  const silent = createBackgroundHarness({ runner: () => undefined });
  assert.deepEqual(await silent.invoke({ type: "START_RUN", config: startConfig }), {
    error: "The background download runner did not start.",
  });
  assert.equal(silent.runnerMessages.length, 50);
});

test("the runner's refusal of a second run reaches the panel", async () => {
  const harness = createBackgroundHarness({
    runner: (message) => (message.type === "RUNNER_START" ? { error: "A background download is already running." } : {}),
  });
  assert.deepEqual(await harness.invoke({ type: "START_RUN", config: startConfig }), {
    error: "A background download is already running.",
  });
});

test("Stop cancels a start that is still waiting for the runner, and stops a running one", async () => {
  let stopRequested = false;
  const harness = createBackgroundHarness({
    runner: (message) => {
      if (message.type === "RUNNER_STOP") return { ok: true };
      return stopRequested ? { ok: true } : undefined;
    },
  });
  const start = harness.invoke({ type: "START_RUN", config: startConfig });
  await until(() => harness.runnerMessages.length > 0);
  stopRequested = true;
  assert.deepEqual(await harness.invoke({ type: "STOP_RUN" }), { ok: true });
  assert.deepEqual(await start, { cancelled: true });
  assert.ok(harness.runnerMessages.some((message) => message.type === "RUNNER_STOP"));

  // With no runner document there is nothing to stop.
  const idle = createBackgroundHarness();
  assert.deepEqual(await idle.invoke({ type: "STOP_RUN" }), { ok: true });
  assert.equal(idle.runnerMessages.length, 0);
});

test("an extension update lock blocks starting a download until it is released", async () => {
  const harness = createBackgroundHarness();
  assert.deepEqual(await harness.invoke({ type: "UPDATE_LOCK_START", lockId: "update-a" }), { acquired: true });
  assert.equal(lockStatuses(harness).at(-1).inProgress, true);

  assert.deepEqual(await harness.invoke({ type: "START_RUN", config: startConfig }), {
    error: "An extension update is in progress.",
  });
  assert.equal(harness.createCalls.length, 0);

  await harness.invoke({ type: "UPDATE_LOCK_END", lockId: "update-a" });
  assert.equal(lockStatuses(harness).at(-1).inProgress, false);
  assert.deepEqual(await harness.invoke({ type: "START_RUN", config: startConfig }), { ok: true });
});

test("an update cannot start while a download is running or starting", async () => {
  let running = true;
  const harness = createBackgroundHarness({ runner: (message) => (message.type === "RUNNER_GET_STATUS" ? { running } : undefined) });
  harness.setDocumentOpen(true);
  assert.deepEqual(await harness.invoke({ type: "UPDATE_LOCK_START", lockId: "update-a" }), {
    acquired: false, message: "Wait for the current download to finish before updating.",
  });
  running = false;
  assert.deepEqual(await harness.invoke({ type: "UPDATE_LOCK_START", lockId: "update-a" }), { acquired: true });
  await harness.invoke({ type: "UPDATE_LOCK_END", lockId: "update-a" });

  // A start still contacting the runner also holds off updates, because both are serialised.
  const start = harness.invoke({ type: "START_RUN", config: startConfig });
  const lock = harness.invoke({ type: "UPDATE_LOCK_START", lockId: "update-b" });
  await harness.invoke({ type: "STOP_RUN" });
  assert.deepEqual(await start, { cancelled: true });
  assert.deepEqual(await lock, { acquired: true });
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
  assert.deepEqual(await harness.invoke({ type: "UPDATE_LOCK_START", lockId: "update-a" }), { acquired: true });
  assert.deepEqual(await harness.invoke({ type: "UPDATE_LOCK_START", lockId: "update-b" }), {
    acquired: false, message: "An extension update is already in progress.",
  });
  assert.equal(lockReads, 1);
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
  const release = harness.invoke({ type: "UPDATE_LOCK_END", lockId: "lease" });
  finishRead();
  await release;
  assert.equal(harness.values.extensionUpdateLock, null);

  await harness.invoke({ type: "UPDATE_LOCK_START", lockId: "lease" });
  const initialExpiry = harness.values.extensionUpdateLock.expiresAt;
  now += 1;
  assert.equal(await harness.invoke({ type: "UPDATE_LOCK_RENEW", lockId: "lease" }), true);
  assert.ok(harness.values.extensionUpdateLock.expiresAt > initialExpiry);
  assert.ok(lockStatuses(harness).at(-1).expiresAt > initialExpiry);
  assert.equal(await harness.invoke({ type: "UPDATE_LOCK_RENEW", lockId: "other" }), false);
});

test("an expired update lock is cleared and reported after worker restoration", async () => {
  const harness = createBackgroundHarness();
  harness.values.extensionUpdateLock = { id: "abandoned", expiresAt: Date.now() - 1 };
  assert.deepEqual(await harness.invoke({ type: "UPDATE_LOCK_STATUS_REQUEST" }), {
    type: "UPDATE_LOCK_STATUS", inProgress: false, expiresAt: null,
  });
  assert.equal(harness.values.extensionUpdateLock, null);
});

test("an update lock that expires after restoration no longer blocks a run", async () => {
  let now = 10_000;
  const harness = createBackgroundHarness({ now: () => now });
  harness.values.extensionUpdateLock = { id: "abandoned", expiresAt: now + 100 };
  assert.equal((await harness.invoke({ type: "UPDATE_LOCK_STATUS_REQUEST" })).inProgress, true);

  now += 101;
  assert.deepEqual(await harness.invoke({ type: "START_RUN", config: startConfig }), { ok: true });
  assert.equal(harness.values.extensionUpdateLock, null);
  assert.equal(lockStatuses(harness).at(-1).inProgress, false);
});

test("downloads return browser IDs, report failures, and can be cancelled", async () => {
  const harness = createBackgroundHarness();
  assert.deepEqual(await harness.invoke({ type: "DOWNLOAD", url: "blob:one", filename: "one.epub" }), { downloadId: 42 });
  assert.deepEqual(plain(harness.downloads[0]), { url: "blob:one", filename: "one.epub", saveAs: false });
  assert.equal(await harness.invoke({ type: "CANCEL_DOWNLOAD", downloadId: 42 }), undefined);
  await until(() => harness.cancelledDownloads.length === 1);
  assert.deepEqual(harness.cancelledDownloads, [42]);

  const failing = createBackgroundHarness({ downloadError: new Error("denied") });
  assert.deepEqual(await failing.invoke({ type: "DOWNLOAD", url: "blob:two", filename: "two.epub", saveAs: true }), {
    error: "denied",
  });
});

test("runner status updates the toolbar badge", async () => {
  const harness = createBackgroundHarness();
  await harness.invoke({ type: "RUNNER_STATUS", status: { running: true, countText: "3 / 10" } });
  assert.deepEqual(plain(harness.badgeCalls.find(([kind]) => kind === "text")[1]), { text: "RUN" });
  assert.match(harness.badgeCalls.findLast(([kind]) => kind === "title")[1].title, /3 \/ 10/);
  const before = harness.badgeCalls.length;
  await harness.invoke({ type: "RUNNER_STATUS", status: { running: true, countText: "3 / 10" } });
  assert.equal(harness.badgeCalls.length, before);
});

test("an idle runner closes only when no side panel can still use its EPUB links", async () => {
  const panels = [{ contextType: "SIDE_PANEL" }];
  let running = false;
  const harness = createBackgroundHarness({ panels, runner: () => ({ running }) });
  harness.setDocumentOpen(true);

  await harness.invoke({ type: "RUNNER_IDLE" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(harness.isDocumentOpen(), true);

  panels.length = 0;
  running = true;
  await harness.invoke({ type: "RUNNER_IDLE" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(harness.isDocumentOpen(), true);

  running = false;
  await harness.invoke({ type: "RUNNER_IDLE" });
  await until(() => !harness.isDocumentOpen());
  assert.deepEqual(harness.closeCalls, ["closed"]);
});

test("an idle report does not close a runner that a start is still creating", async () => {
  let finishCreate;
  const harness = createBackgroundHarness({
    createDocument: () => new Promise((resolve) => { finishCreate = resolve; }),
  });
  const start = harness.invoke({ type: "START_RUN", config: startConfig });
  await until(() => finishCreate);
  await harness.invoke({ type: "RUNNER_IDLE" });
  finishCreate();
  assert.deepEqual(await start, { ok: true });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(harness.closeCalls, []);
});

test("the worker leaves runner requests for the offscreen runner to answer", async () => {
  const harness = createBackgroundHarness();
  for (const type of ["RUNNER_START", "RUNNER_STOP", "RUNNER_GET_STATUS", "RUNNER_CLEAR_VOLUMES"]) {
    assert.equal(harness.runtimeMessage.listeners[0]({ type }, {}, () => {}), false);
  }
});
