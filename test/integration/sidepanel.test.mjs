import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { createReconnectingPort } from "../../extension/lib/reconnecting-port.js";
import * as panelState from "../../extension/lib/runner-panel-state.js";

function event() {
  const listeners = [];
  return {
    listeners,
    addListener(listener) { listeners.push(listener); },
    emit(...args) { for (const listener of listeners) listener(...args); },
  };
}

function makeElement() {
  const listeners = new Map();
  const classes = new Set();
  return {
    hidden: false,
    disabled: false,
    checked: false,
    value: "",
    textContent: "",
    innerHTML: "",
    style: {},
    listeners,
    classList: {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      toggle: (name, enabled) => enabled ? classes.add(name) : classes.delete(name),
      contains: (name) => classes.has(name),
    },
    addEventListener(name, listener) {
      const handlers = listeners.get(name) || [];
      handlers.push(listener);
      listeners.set(name, handlers);
    },
    append() {},
    appendChild() {},
    getAttribute() { return null; },
    querySelector() { return makeElement(); },
  };
}

function makePort() {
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

async function loadSidePanel() {
  const port = makePort();
  const nodes = new Map();
  const byId = (id) => {
    if (!nodes.has(id)) nodes.set(id, makeElement());
    return nodes.get(id);
  };
  const chrome = {
    runtime: {
      connect: ({ name }) => {
        assert.equal(name, "sidepanel-ui");
        return port;
      },
      getManifest: () => ({ version: "0.1.20" }),
    },
    storage: { local: { get: async (defaults) => defaults, set: async () => {} } },
    tabs: { onActivated: event(), onUpdated: event(), query: async () => [] },
    scripting: { executeScript: async () => [] },
  };
  const document = {
    getElementById: byId,
    querySelector: () => byId("wait-time"),
    querySelectorAll: () => [],
    createElement: makeElement,
  };
  const sourceUrl = new URL("../../extension/sidepanel.js", import.meta.url);
  const source = fs.readFileSync(sourceUrl, "utf8")
    .replace(/^import[\s\S]*?;\s*/gm, "");
  class ChapterCache {}
  class ScribbleFetcher {
    constructor() {}
    setDelayMs() {}
  }
  const sandbox = {
    chrome,
    document,
    window: { location: { href: "chrome-extension://test/sidepanel.html" } },
    URL,
    Blob,
    AbortController,
    Map,
    Set,
    Promise,
    setTimeout,
    clearTimeout,
    console,
    confirm: () => true,
    ChapterCache,
    parseSafeHtml: () => null,
    buildEpubBytes: async () => new Uint8Array(),
    chunkChaptersIntoVolumes: () => [],
    sanitizeFilename: (name) => name,
    checkLatestRelease: async () => ({ updateAvailable: false }),
    downloadAndInstallLatestUpdate: async () => {},
    createReconnectingPort,
    DEFAULT_DELAY_MS: 7500,
    ScribbleFetcher,
    classifyScribbleUrl: () => ({ kind: "other" }),
    extractChapterNumberFromTitle: () => null,
    normalizeTocOldestFirst: (entries) => entries,
    parseChapterDocument: () => ({}),
    parseSeriesDocument: () => ({}),
    ...panelState,
  };

  await vm.runInNewContext(`(async () => { ${source}\n })()`, sandbox, { filename: fileURLToPath(sourceUrl) });
  return { port, byId, chrome };
}

test("side panel entry point connects to the worker and renders background progress", async () => {
  const { port, byId, chrome } = await loadSidePanel();
  assert.equal(byId("extVersionLabel").textContent, "v0.1.20");
  assert.equal(chrome.tabs.onActivated.listeners.length, 1);

  port.send({
    type: "RUNNER_STATUS",
    status: {
      running: true,
      countText: "12 / 100",
      detail: "Fetching chapter 12…",
      progressPercent: 12,
      eta: "~8m",
      wait: "4.5s",
      waitVisible: true,
      volumes: [],
    },
  });

  assert.equal(byId("actionCard").hidden, false);
  assert.equal(byId("progressPanel").hidden, false);
  assert.equal(byId("progressCountText").textContent, "12 / 100");
  assert.equal(byId("progressDetailText").textContent, "Fetching chapter 12…");
  assert.equal(byId("progressBarFill").style.width, "12%");
  assert.equal(byId("etaText").textContent, "~8m");
  assert.equal(byId("wait-time").textContent, "4.5s");
  assert.equal(byId("startRunBtn").disabled, true);
});

test("side panel honors the shared update lock and releases it on a no-update result", async () => {
  const { port, byId } = await loadSidePanel();
  port.send({ type: "UPDATE_LOCK_STATUS", inProgress: true });
  assert.equal(byId("startRunBtn").disabled, true);
  assert.equal(byId("updateExtBtn").disabled, true);

  port.send({ type: "UPDATE_LOCK_STATUS", inProgress: false });
  assert.equal(byId("startRunBtn").disabled, false);

  const clickUpdate = byId("updateExtBtn").listeners.get("click")[0];
  const update = clickUpdate({ shiftKey: false });
  const lockRequest = port.messages.findLast((message) => message.type === "UPDATE_LOCK_START");
  assert.ok(lockRequest);
  port.send({
    type: "UPDATE_LOCK_RESULT",
    requestId: lockRequest.requestId,
    acquired: true,
  });
  await update;

  assert.ok(port.messages.some((message) => message.type === "UPDATE_LOCK_END" && message.lockId === lockRequest.lockId));
  assert.equal(byId("startRunBtn").disabled, false);
});
