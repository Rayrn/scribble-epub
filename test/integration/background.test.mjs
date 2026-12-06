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

function makePort(name) {
  const messages = [];
  const onMessage = event();
  return {
    name,
    messages,
    onMessage,
    onDisconnect: event(),
    postMessage(message) { messages.push(message); },
    send(message) { onMessage.emit(message); },
  };
}

function createBackgroundUnitHarness() {
  const connectEvent = event();
  const storage = {};
  const chrome = {
    runtime: {
      onInstalled: event(), onStartup: event(), onMessage: event(), onConnect: connectEvent,
      getURL: () => "chrome-extension://unit-test/",
    },
    sidePanel: { setPanelBehavior: async () => {} },
    declarativeNetRequest: { updateSessionRules: async () => {} },
    storage: { session: {
      async get(key) { return { [key]: storage[key] }; },
      async set(values) { Object.assign(storage, values); },
    } },
    action: { setBadgeText() {}, setBadgeBackgroundColor() {}, setTitle() {} },
    downloads: { download: async () => 1 },
    cookies: { getAll: async () => [], set: async () => {} },
  };
  const sourceUrl = new URL("../../extension/background.js", import.meta.url);
  const source = fs.readFileSync(sourceUrl, "utf8");
  vm.runInNewContext(source, { chrome, URL, Date, Promise, setTimeout, console }, {
    filename: fileURLToPath(sourceUrl),
  });
  return {
    storage,
    connectPanel() {
      const port = makePort("sidepanel-ui");
      connectEvent.emit(port);
      return port;
    },
  };
}

async function until(predicate) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.fail("Expected background message was not received");
}

test("background entry point shares update ownership and blocks run starts while locked", async () => {
  const harness = createBackgroundUnitHarness();
  const updatingPanel = harness.connectPanel();
  const otherPanel = harness.connectPanel();
  await until(() => updatingPanel.messages.some((message) => message.type === "UPDATE_LOCK_STATUS"));

  updatingPanel.send({ type: "UPDATE_LOCK_START", requestId: 7, lockId: "unit-update" });
  await until(() => updatingPanel.messages.some((message) => message.type === "UPDATE_LOCK_RESULT"));
  const result = updatingPanel.messages.find((message) => message.type === "UPDATE_LOCK_RESULT");
  assert.equal(result.requestId, 7);
  assert.equal(result.acquired, true);
  assert.equal(harness.storage.extensionUpdateLock.id, "unit-update");

  await until(() => otherPanel.messages.some((message) => message.type === "UPDATE_LOCK_STATUS" && message.inProgress));
  otherPanel.send({ type: "START_RUN", config: { state: {} } });
  await until(() => otherPanel.messages.some((message) => message.type === "CONTROL_ERROR"));
  assert.equal(otherPanel.messages.find((message) => message.type === "CONTROL_ERROR").message, "An extension update is in progress.");

  updatingPanel.send({ type: "UPDATE_LOCK_END", lockId: "unit-update" });
  await until(() => otherPanel.messages.some((message) => message.type === "UPDATE_LOCK_STATUS" && !message.inProgress));
  assert.equal(harness.storage.extensionUpdateLock, null);
});
