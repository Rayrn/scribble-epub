import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { createLockManager } from "./fake-locks.mjs";
import { discoverVolumeBoundarySuggestions, getVolumeBoundaryWindow } from "../../extension/lib/epub.js";
import {
  MAX_CHAPTERS_PER_RUN,
  buildVolumeEpub,
  createChapterSkipMatcher,
  formatDuration,
  toCleanerOptions,
} from "../../extension/lib/run-controller.js";
import { chunkChaptersIntoVolumes as realChunkChaptersIntoVolumes } from "../../extension/lib/epub.js";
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
  const children = [];
  const attributes = new Map();
  const queriedElements = new Map();
  return {
    hidden: false,
    disabled: false,
    checked: false,
    value: "",
    textContent: "",
    innerHTML: "",
    style: {},
    dataset: {},
    listeners,
    children,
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
    append(...elements) { children.push(...elements); },
    appendChild(element) { children.push(element); },
    replaceChildren(...elements) { children.splice(0, children.length, ...elements); },
    click() { this.clicked = true; },
    focus() { this.focused = true; },
    getAttribute(name) { return attributes.get(name) ?? null; },
    setAttribute(name, value) { attributes.set(name, String(value)); },
    closest(selector) {
      return selector === "input[data-chapter-url]" && this.dataset.chapterUrl ? this : null;
    },
    querySelector(selector) {
      if (!queriedElements.has(selector)) queriedElements.set(selector, makeElement());
      return queriedElements.get(selector);
    },
  };
}

const RESULT_TYPES = new Set(["DOWNLOAD_RESULT", "RUNNER_STATUS_RESULT"]);

// A stand-in for chrome.runtime messaging. `messages` records every request the panel sends;
// `send` delivers a broadcast, or answers a request when given a *_RESULT with its requestId.
// Requests other than START_RUN stay unanswered until a test answers them.
function makePort() {
  const onMessage = event();
  const messages = [];
  const pending = new Map();
  let nextRequestId = 0;
  return {
    messages,
    onMessage,
    onDisconnect: { emit() {
      for (const { reject } of pending.values()) reject(new Error("Could not establish connection. Receiving end does not exist."));
      pending.clear();
    } },
    sendMessage(message) {
      const requestId = ++nextRequestId;
      const recorded = { ...message };
      Object.defineProperty(recorded, "requestId", { value: requestId, enumerable: false });
      messages.push(recorded);
      if (message.type === "START_RUN") {
        return Promise.resolve({ ok: true, status: { running: true, context: { runId: "test-run", ...message.config } } });
      }
      return new Promise((resolve, reject) => pending.set(requestId, { resolve, reject }));
    },
    send(message) {
      if (!RESULT_TYPES.has(message.type)) {
        onMessage.emit(message);
        return;
      }
      const request = pending.get(message.requestId);
      if (!request) return;
      pending.delete(message.requestId);
      const { type: _type, requestId: _requestId, ...result } = message;
      request.resolve(result);
    },
  };
}

async function loadSidePanel(options = {}) {
  const port = makePort();
  const nodes = new Map();
  const savedPrefs = {};
  const createdElements = [];
  const revokedUrls = [];
  const windowListeners = new Map();
  const URLApi = class TestURL extends URL {};
  URLApi.createObjectURL = (blob) => {
    options.onObjectUrl?.(blob);
    return "blob:test-" + (revokedUrls.length + createdElements.length + 1);
  };
  URLApi.revokeObjectURL = (url) => revokedUrls.push(url);
  const byId = (id) => {
    if (!nodes.has(id)) nodes.set(id, makeElement());
    return nodes.get(id);
  };
  const chips = (options.grabPresets || []).map((value) => {
    const chip = makeElement();
    chip.setAttribute("data-grab", value);
    return chip;
  });
  const cache = options.cache || {};
  const fetcherOptions = options.fetcher || {};
  const storageDefaults = (keys) => {
    if (typeof keys === "string") return { [keys]: savedPrefs[keys] };
    if (Array.isArray(keys)) return Object.fromEntries(keys.map((key) => [key, savedPrefs[key]]));
    return { ...keys };
  };
  const chrome = {
    runtime: {
      sendMessage: (message) => port.sendMessage(message),
      onMessage: port.onMessage,
      getManifest: () => ({ version: "0.1.20" }),
    },
    storage: { local: {
      get: async (defaults) => options.storageGet
        ? options.storageGet(defaults)
        : ({ ...storageDefaults(defaults), ...savedPrefs }),
      set: async (values) => options.storageSet
        ? options.storageSet(values)
        : Object.assign(savedPrefs, values),
    }, onChanged: event() },
    tabs: { onActivated: event(), onUpdated: event(), query: async () => options.tabs || [] },
    scripting: { executeScript: async (...args) => options.executeScript?.(...args) || [] },
  };
  const themeButtons = ["light", "system", "dark"].map((choice) => {
    const button = makeElement();
    button.dataset.themeChoice = choice;
    return button;
  });
  const document = {
    activeElement: null,
    documentElement: { dataset: {} },
    getElementById: byId,
    querySelector: () => byId("wait-time"),
    querySelectorAll: (selector) => selector === "[data-grab]" ? chips : selector === "[data-theme-choice]" ? themeButtons : [],
    createElement: (tag) => {
      const element = makeElement();
      element.tagName = tag;
      createdElements.push(element);
      return element;
    },
  };
  const sourceUrl = new URL("../../extension/sidepanel.js", import.meta.url);
  const source = fs.readFileSync(sourceUrl, "utf8")
    .replace(/^import[\s\S]*?;\s*/gm, "");
  class ChapterCache {
    async countChaptersForSeries(...args) { return await cache.countChaptersForSeries?.(...args) ?? 0; }
    async getChaptersForSeries(...args) { return await cache.getChaptersForSeries?.(...args) ?? []; }
    async getSeries(...args) { return await cache.getSeries?.(...args) ?? null; }
    async saveSeries(...args) { return await cache.saveSeries?.(...args); }
    async saveChapter(...args) { return await cache.saveChapter?.(...args) ?? args[0]; }
    async clearSeriesCache(...args) { return await cache.clearSeriesCache?.(...args) ?? 0; }
    async clearChaptersForSeries(...args) { return await cache.clearChaptersForSeries?.(...args) ?? 0; }
    async importSeriesArchive(...args) { return await cache.importSeriesArchive?.(...args); }
  }
  class ScribbleFetcher {
    constructor(config) { this.config = config; }
    setDelayMs(value) { this.delayMs = value; }
    async fetchDocument(...args) { return fetcherOptions.fetchDocument?.(...args); }
    async fetchBinary(...args) { return fetcherOptions.fetchBinary?.(...args) ?? null; }
    async fetchSeriesTocOldestFirst(...args) { return fetcherOptions.fetchSeriesTocOldestFirst?.(...args) ?? []; }
    async clearNavigationHeaders(...args) { return fetcherOptions.clearNavigationHeaders?.(...args); }
  }
  const locks = options.locks || createLockManager();
  const sandbox = {
    chrome,
    navigator: { locks },
    document,
    window: {
      location: { href: "chrome-extension://test/sidepanel.html" },
      addEventListener: (type, callback) => windowListeners.set(type, callback),
    },
    URL: URLApi,
    Blob,
    AbortController,
    Map,
    Set,
    Promise,
    setTimeout: options.setTimeout || setTimeout,
    clearTimeout: options.clearTimeout || clearTimeout,
    console,
    confirm: options.confirm || (() => true),
    ChapterCache,
    discoverVolumeBoundarySuggestions,
    getVolumeBoundaryWindow,
    MAX_CHAPTERS_PER_RUN,
    buildVolumeEpub,
    createChapterSkipMatcher,
    formatDuration,
    parseSafeHtml: options.parseSafeHtml || (() => null),
    buildEpubBytes: options.buildEpubBytes || (async () => new Uint8Array()),
    chunkChaptersIntoVolumes: options.chunkChaptersIntoVolumes || (() => []),
    sanitizeFilename: options.sanitizeFilename || ((name) => name),
    checkLatestRelease: options.checkLatestRelease || (async () => ({ updateAvailable: false })),
    downloadAndInstallLatestUpdate: options.downloadAndInstallLatestUpdate || (async () => {}),
    DEFAULT_DELAY_MS: 7500,
    ScribbleFetcher,
    classifyScribbleUrl: options.classifyScribbleUrl || (() => ({ kind: "other" })),
    extractChapterNumberFromTitle: options.extractChapterNumberFromTitle || (() => null),
    normalizeTocOldestFirst: options.normalizeTocOldestFirst || ((entries) => entries),
    parseChapterDocument: options.parseChapterDocument || (() => ({})),
    parseSeriesDocument: options.parseSeriesDocument || (() => ({})),
    ...panelState,
  };

  const internals = await vm.runInNewContext(`(async () => { ${source}
    return {
      state, cache, fetcher, selectedCacheChapterIds, cacheChapterRecords,
      refreshCacheBadges, renderCacheChapterList, refreshCacheChapterList,
      refreshNewestCachedChapter, validateCacheArchive, handleImportSeriesCache,
      handleExportSeriesCache, handleClearSelectedCache, setStartPoint, renderStoryState, renderTocDropdown,
      hydrateFromCachedSeries, applyParsedDocument, detectActiveTab,
      handleLoadFullToc, launchBackgroundRun, handleRepackCached,
      saveSkippedChapterUrls, resetSkippedChapterSelectionForStoryChange, autoDiscoverVolumeBoundaries,
      clearGeneratedVolumes, maybeFetchCoverBytes, emitVolume,
      requestBackgroundDownload, withOperationLock,
      applyRemoteRunStatus, restoreRunnerContext, buildBackgroundRunConfig,
      renderVolumesList, savePrefs, updateVolumePreviewHint,
      getCachedChapterStartNumber, showBanner, renderSkippedChapterList, loadSavedSkipSelections,
    };
  })()`, sandbox, { filename: fileURLToPath(sourceUrl) });
  return { port, byId, document, chrome, locks, chips, cache, fetcherOptions, savedPrefs, createdElements, revokedUrls, windowListeners, internals };
}

function seriesPageOptions(seriesUrl, overrides = {}) {
  const seriesId = "411747";
  return {
    tabs: [{ id: 9, url: seriesUrl, active: true }],
    executeScript: async () => [{ result: { href: seriesUrl, html: "<html>series</html>" } }],
    parseSafeHtml: (html) => ({ html }),
    classifyScribbleUrl: (value) => {
      if (value === seriesUrl) return { kind: "series", canonicalUrl: seriesUrl, seriesId };
      const chapterMatch = String(value).match(/\/chapter\/(\d+)/);
      if (chapterMatch) return {
        kind: "chapter", canonicalUrl: value, seriesId, chapterId: chapterMatch[1],
      };
      return { kind: "other" };
    },
    parseSeriesDocument: () => ({
      seriesId, seriesUrl, title: "Example Story", author: "Example Author",
      coverUrl: null, description: "", genres: [], totalChapters: 3,
      firstChapterUrl: "https://www.scribblehub.com/read/story/chapter/1/",
      continueChapterUrl: null, continueChapterLabel: null,
    }),
    cache: {
      async getSeries() { return null; },
      async getChaptersForSeries() { return []; },
      async countChaptersForSeries() { return 0; },
      async saveSeries() {},
    },
    extractChapterNumberFromTitle: (title) => Number(String(title).match(/^Chapter (\d+)/)?.[1]) || null,
    ...overrides,
  };
}

async function runTocLoadWithGrantedOperationLock(panel) {
  let lockHeldDuringLoad = false;
  const fetchToc = panel.fetcherOptions.fetchSeriesTocOldestFirst;
  panel.fetcherOptions.fetchSeriesTocOldestFirst = async (...args) => {
    lockHeldDuringLoad = panel.locks.held.has("scribble-epub-operation");
    return fetchToc ? fetchToc(...args) : [];
  };
  await panel.internals.handleLoadFullToc();
  assert.ok(lockHeldDuringLoad, "TOC loading should hold the shared operation lock");
  assert.equal(panel.locks.held.size, 0, "TOC loading should release the shared operation lock");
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

test("side panel takes the shared operation lock for an update and releases it on a no-update result", async () => {
  let lockHeldDuringCheck = false;
  const panel = await loadSidePanel({
    checkLatestRelease: async () => {
      lockHeldDuringCheck = panel.locks.held.has("scribble-epub-operation");
      return { latestVersion: "0.1.20", currentVersion: "0.1.20", updateAvailable: false };
    },
  });
  await panel.byId("updateExtBtn").listeners.get("click")[0]({ shiftKey: false });

  assert.equal(lockHeldDuringCheck, true);
  assert.equal(panel.locks.held.size, 0);
  assert.match(panel.byId("statusBanner").textContent, /Up to date/);
  assert.equal(panel.byId("startRunBtn").disabled, false);
});
test("an operation lock held by one operation refuses a second until it is released", async () => {
  const { byId, internals, locks } = await loadSidePanel();
  let nested = "not run";
  const outer = await internals.withOperationLock(async () => {
    assert.equal(locks.held.has("scribble-epub-operation"), true);
    nested = await internals.withOperationLock(async () => "ran");
    assert.match(byId("statusBanner").textContent, /in progress/);
    return "outer done";
  });

  assert.equal(outer, "outer done");
  assert.equal(nested, undefined);
  assert.equal(locks.held.size, 0);
  assert.equal(await internals.withOperationLock(async () => "again"), "again");
});
test("a started update keeps the operation lock and the controls disabled until reload", async () => {
  const { byId, locks } = await loadSidePanel({
    checkLatestRelease: async () => ({ latestVersion: "0.2.0", currentVersion: "0.1.20", updateAvailable: true }),
    downloadAndInstallLatestUpdate: async () => {},
  });

  // The handler never settles: the panel is expected to reload while it waits.
  byId("updateExtBtn").listeners.get("click")[0]({ shiftKey: false });
  await new Promise((resolve) => setTimeout(resolve, 5));

  assert.equal(locks.held.has("scribble-epub-operation"), true);
  assert.equal(byId("startRunBtn").disabled, true);
});
test("Stop asks the background to stop a remote run", async () => {
  const { byId, port, internals } = await loadSidePanel();
  internals.applyRemoteRunStatus({ running: true, context: { state: { seriesId: "123" } } });
  byId("stopRunBtn").listeners.get("click")[0]();
  assert.ok(port.messages.some((message) => message.type === "STOP_RUN"));
});

test("side panel detects an open chapter, caches it, and dispatches the configured background run", async () => {
  const url = "https://www.scribblehub.com/read/411747-story/chapter/411851/";
  const chapter = {
    seriesId: "411747",
    chapterId: "411851",
    title: "Chapter 101: The Next Step",
    url,
    seriesTitle: "Example Story",
    seriesUrl: "https://www.scribblehub.com/series/411747/story/",
    author: "Example Author",
    rawContentHtml: "<p>Already open in the tab.</p>",
    wordCount: 5,
  };
  const savedChapters = [];
  const { port, byId, savedPrefs } = await loadSidePanel({
    tabs: [{ id: 8, url, active: true }],
    executeScript: async () => [{ result: { href: url, html: "<html>chapter</html>" } }],
    parseSafeHtml: (html) => ({ html }),
    classifyScribbleUrl: (value) => value === url
      ? { kind: "chapter", canonicalUrl: url, inferredSeriesUrl: chapter.seriesUrl, seriesId: chapter.seriesId }
      : { kind: "other" },
    parseChapterDocument: () => chapter,
    extractChapterNumberFromTitle: (title) => Number(title.match(/^Chapter (\d+)/)?.[1]) || null,
    cache: {
      async saveChapter(item) { savedChapters.push(item); return item; },
      async getSeries() { return null; },
      async getChaptersForSeries() { return savedChapters; },
      async countChaptersForSeries() { return savedChapters.length; },
    },
  });

  assert.deepEqual(savedChapters.map(({ chapterId }) => chapterId), ["411851"]);
  assert.equal(byId("storyTitleText").textContent, "Example Story");
  assert.equal(byId("storyAuthorText").textContent, "Example Author");
  assert.equal(byId("cachedCountBadge").textContent, "1 cached");
  assert.equal(byId("startChapterLabel").textContent, "Chapter 101: The Next Step");
  assert.equal(byId("startNumberInput").value, 101);

  byId("totalToGrabInput").value = "25";
  byId("chunkSizeInput").value = "10";
  byId("delaySecondsInput").value = "3";
  byId("titleInput").value = "Edited Story";
  byId("authorInput").value = "Edited Author";
  await byId("startRunBtn").listeners.get("click")[0]();

  const start = port.messages.find((message) => message.type === "START_RUN");
  assert.ok(start);
  assert.equal(start.config.state.startUrl, url);
  assert.equal(start.config.state.seriesId, "411747");
  assert.equal(start.config.titleOverride, "Edited Story");
  assert.equal(start.config.authorOverride, "Edited Author");
  assert.equal(start.config.startNumber, 101);
  assert.equal(start.config.totalToGrab, 25);
  assert.equal(start.config.chunkSize, 10);
  assert.equal(start.config.delaySeconds, 3);
  assert.equal(savedPrefs.totalToGrab, 25);
  assert.equal(byId("startRunBtn").disabled, true);
});

test("side panel loads an oldest-first TOC and resets controls after completion", async () => {
  const seriesUrl = "https://www.scribblehub.com/series/411747/story/";
  const entries = [
    { index: 1, title: "Chapter 1: First", url: "https://www.scribblehub.com/read/story/chapter/1/" },
    { index: 2, title: "Interlude: Between", url: "https://www.scribblehub.com/read/story/chapter/2/" },
  ];
  const saveCalls = [];
  const panel = await loadSidePanel({
    tabs: [{ id: 9, url: seriesUrl, active: true }],
    executeScript: async () => [{ result: { href: seriesUrl, html: "<html>series</html>" } }],
    parseSafeHtml: (html) => ({ html }),
    classifyScribbleUrl: (value) => value === seriesUrl
      ? { kind: "series", canonicalUrl: seriesUrl, seriesId: "411747" }
      : { kind: "other" },
    parseSeriesDocument: () => ({
      seriesId: "411747", seriesUrl, title: "Example Story", author: "Author",
      totalChapters: 2, firstChapterUrl: entries[0].url, continueChapterUrl: entries[1].url,
      continueChapterLabel: "Continue at Interlude", genres: [],
    }),
    cache: {
      async getSeries() { return null; },
      async getChaptersForSeries() { return []; },
      async countChaptersForSeries() { return 0; },
      async saveSeries(record) { saveCalls.push(record); },
    },
    fetcher: {
      async fetchSeriesTocOldestFirst(config) {
        assert.equal(config.seriesMeta.seriesId, "411747");
        assert.equal(config.tabId, 9);
        config.onProgress({ phase: "ajax", loaded: 1, total: 2 });
        return entries;
      },
      async clearNavigationHeaders() {},
    },
  });

  const { byId, fetcherOptions } = panel;
  await runTocLoadWithGrantedOperationLock(panel);

  assert.equal(byId("tocPickerWrap").hidden, false);
  assert.equal(byId("tocStartSelect").children.length, 2);
  assert.equal(byId("startChapterLabel").textContent, "#1 — Chapter 1: First");
  assert.equal(byId("startNumberInput").value, 1);
  assert.match(byId("statusBanner").textContent, /Loaded 2 chapters sorted Oldest/);
  assert.equal(byId("progressPanel").hidden, true);
  assert.equal(byId("progressCountText").textContent, "1 / 2");
  assert.equal(byId("progressBarFill").style.width, "50%");
  assert.equal(byId("progressDetailText").textContent, "Loading full chapter list…");
  assert.equal(byId("stopRunBtn").hidden, true);
  assert.equal(saveCalls.at(-1).totalChapters, 2);
  assert.equal(typeof fetcherOptions.fetchSeriesTocOldestFirst, "function");
});

test("side panel filters cached chapters and clears only the selected visible records", async () => {
  const seriesUrl = "https://www.scribblehub.com/series/411747/story/";
  let chapterRecords = [
    { seriesId: "411747", chapterId: "1", title: "Chapter 1: First", url: "https://www.scribblehub.com/read/story/chapter/1/", rawContentHtml: "one" },
    { seriesId: "411747", chapterId: "2", title: "Interlude: Between", url: "https://www.scribblehub.com/read/story/chapter/2/", rawContentHtml: "two" },
    { seriesId: "411747", chapterId: "3", title: "Chapter 2: Second", url: "https://www.scribblehub.com/read/story/chapter/3/", rawContentHtml: "three" },
  ];
  let clearedIds;
  const { byId } = await loadSidePanel(seriesPageOptions(seriesUrl, {
    cache: {
      async getSeries() { return null; },
      async getChaptersForSeries() { return chapterRecords; },
      async countChaptersForSeries() { return chapterRecords.length; },
      async saveSeries() {},
      async clearChaptersForSeries(_seriesId, ids) {
        clearedIds = ids;
        chapterRecords = chapterRecords.filter((chapter) => !ids.includes(chapter.chapterId));
        return ids.length;
      },
    },
    confirm: () => true,
  }));

  byId("cacheManagerDetails").open = true;
  await byId("cacheManagerDetails").listeners.get("toggle")[0]();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(byId("cacheChapterList").children.length, 3);

  byId("cacheChapterFilterInput").value = "interlude";
  byId("cacheChapterFilterInput").listeners.get("input")[0]();
  assert.equal(byId("cacheChapterList").children.length, 1);
  const [label] = byId("cacheChapterList").children;
  assert.match(label.children[1].textContent, /Interlude/);

  byId("selectVisibleCacheBtn").listeners.get("click")[0]();
  assert.equal(byId("cacheSelectionSummary").textContent, "1 selected");
  await byId("clearSelectedCacheBtn").listeners.get("click")[0]();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(JSON.parse(JSON.stringify(clearedIds)), ["2"]);
  assert.equal(chapterRecords.length, 2);
  assert.match(byId("statusBanner").textContent, /Cleared 1 selected cached chapter/);
});

test("side panel exports the active series cache as a downloadable JSON archive", async () => {
  const seriesUrl = "https://www.scribblehub.com/series/411747/story/";
  const chapter = {
    seriesId: "411747", chapterId: "1", title: "Chapter 1: First",
    url: "https://www.scribblehub.com/read/story/chapter/1/", rawContentHtml: "<p>Body</p>",
  };
  const timers = [];
  const { byId, createdElements } = await loadSidePanel(seriesPageOptions(seriesUrl, {
    cache: {
      async getSeries() { return { seriesId: "411747", seriesUrl, title: "Example Story", author: "Example Author" }; },
      async getChaptersForSeries() { return [chapter]; },
      async countChaptersForSeries() { return 1; },
      async saveSeries() {},
    },
    sanitizeFilename: (name) => name.replaceAll(" ", "-"),
    setTimeout: (callback, delay) => { timers.push({ callback, delay }); return timers.length; },
  }));

  await byId("exportCacheBtn").listeners.get("click")[0]();
  await new Promise((resolve) => setImmediate(resolve));
  const link = createdElements.find((element) => element.tagName === "a");
  assert.ok(link);
  assert.equal(link.download, "Example-Story-cache.json");
  assert.equal(link.clicked, true);
  assert.equal(timers[0].delay, 60_000);
  assert.match(byId("statusBanner").textContent, /Exported 1 cached chapter/);
});

test("cache archive validation normalises metadata and rejects invalid, mismatched, and duplicate chapters", async () => {
  const seriesUrl = "https://www.scribblehub.com/series/411747/story/";
  const { internals } = await loadSidePanel(seriesPageOptions(seriesUrl));
  const archive = {
    format: "scribble-hub-to-epub-cache",
    version: 1,
    series: { seriesId: "411747", seriesUrl, title: "Story", genres: ["Fantasy"] },
    chapters: [{
      seriesId: "411747", chapterId: "9",
      url: "https://www.scribblehub.com/read/story/chapter/9/",
      title: "Chapter 9", rawContentHtml: "<p>Body</p>", nextUrl: "https://example.org/invalid",
    }],
  };

  const normalised = internals.validateCacheArchive(archive);
  assert.equal(normalised.series.seriesUrl, seriesUrl);
  assert.equal(normalised.chapters[0].seriesTitle, "Story");
  assert.equal(normalised.chapters[0].nextUrl, null);
  assert.equal(normalised.chapters[0].wordCount, 0);
  const invalidSeriesUrl = internals.validateCacheArchive({
    ...archive,
    series: { ...archive.series, seriesUrl: "https://example.org/not-a-story" },
  });
  assert.equal(invalidSeriesUrl.series.seriesUrl, "https://www.scribblehub.com/series/411747/");
  assert.throws(() => internals.validateCacheArchive({ ...archive, format: "unknown" }), /not a supported/);
  assert.throws(() => internals.validateCacheArchive({ ...archive, chapters: [] }), /missing its series/);
  assert.throws(() => internals.validateCacheArchive({ ...archive, series: { ...archive.series, seriesId: "999" } }), /matching Scribble Hub series/);
  assert.throws(() => internals.validateCacheArchive({
    ...archive,
    chapters: [...archive.chapters, { ...archive.chapters[0] }],
  }), /malformed or mismatched chapter/);
  assert.throws(() => internals.validateCacheArchive({
    ...archive,
    chapters: [{ ...archive.chapters[0], rawContentHtml: null }],
  }), /malformed or mismatched chapter/);
});

test("cache import confirms replacements, imports normalised records, and reports malformed files", async () => {
  const seriesUrl = "https://www.scribblehub.com/series/411747/story/";
  const imported = [];
  const archive = {
    format: "scribble-hub-to-epub-cache", version: 1,
    series: { seriesId: "411747", seriesUrl, title: "Imported Story", author: "Author" },
    chapters: [{
      seriesId: "411747", chapterId: "9",
      url: "https://www.scribblehub.com/read/story/chapter/9/",
      title: "Chapter 9", rawContentHtml: "<p>Body</p>",
    }],
  };
  const { byId, internals } = await loadSidePanel(seriesPageOptions(seriesUrl, {
    cache: {
      async getSeries() { return null; },
      async getChaptersForSeries() { return []; },
      async countChaptersForSeries() { return 0; },
      async saveSeries() {},
      async importSeriesArchive(...args) { imported.push(args); },
    },
  }));
  const fileEvent = { target: { files: [{ text: async () => JSON.stringify(archive) }], value: "cache.json" } };
  await internals.handleImportSeriesCache(fileEvent);
  assert.equal(fileEvent.target.value, "");
  assert.equal(imported.length, 1);
  assert.equal(imported[0][1][0].seriesId, "411747");
  assert.match(byId("statusBanner").textContent, /Imported 1 cached chapter/);

  await internals.handleImportSeriesCache({ target: { files: [{ text: async () => "not json" }], value: "bad.json" } });
  assert.match(byId("statusBanner").textContent, /Cache import failed/);
});

test("export is limited to the ticked chapters and says so", async () => {
  const seriesUrl = "https://www.scribblehub.com/series/411747/story/";
  const records = ["1", "2", "3"].map((id) => ({
    seriesId: "411747", chapterId: id, title: `Chapter ${id}`, url: `https://www.scribblehub.com/read/story/chapter/${id}/`,
    rawContentHtml: `<p>${id}</p>`,
  }));
  let exported = null;
  let pendingBlob = null;
  const { byId, createdElements, internals } = await loadSidePanel(seriesPageOptions(seriesUrl, {
    cache: {
      async getSeries() { return { seriesId: "411747", seriesUrl, title: "Example Story", author: "A" }; },
      async getChaptersForSeries() { return records; },
      async countChaptersForSeries() { return records.length; },
      async saveSeries() {},
    },
    sanitizeFilename: (name) => name.replaceAll(" ", "-"),
    onObjectUrl: (blob) => { pendingBlob = blob; },
    // Each export schedules a 60s object-URL revocation; a real timer would keep the worker alive.
    setTimeout: () => 0,
  }));
  internals.state.seriesId = "411747";
  byId("cacheManagerDetails").open = true;
  await byId("cacheManagerDetails").listeners.get("toggle")[0]();
  await new Promise((resolve) => setImmediate(resolve));
  const exportClick = async () => {
    await byId("exportCacheBtn").listeners.get("click")[0]();
    await new Promise((resolve) => setImmediate(resolve));
    exported = JSON.parse(await pendingBlob.text());
  };
  const lastLink = () => createdElements.filter((element) => element.tagName === "a").at(-1);

  assert.equal(byId("exportCacheBtn").textContent, "Export all");
  await exportClick();
  assert.deepEqual(exported.chapters.map((chapter) => chapter.chapterId), ["1", "2", "3"]);
  assert.equal(lastLink().download, "Example-Story-cache.json");

  // Tick chapters 1 and 3 in the manager.
  const rows = byId("cacheChapterList").children;
  for (const index of [0, 2]) {
    const checkbox = rows[index].children[0];
    checkbox.checked = true;
    checkbox.listeners.get("change")[0]();
  }
  assert.equal(byId("exportCacheBtn").textContent, "Export selected (2)");
  await exportClick();
  assert.deepEqual(exported.chapters.map((chapter) => chapter.chapterId), ["1", "3"]);
  assert.equal(lastLink().download, "Example-Story-cache-partial.json");
  assert.match(byId("statusBanner").textContent, /Exported 2 of 3 cached chapter/);

  // Ticking everything exports the full set, so it is not marked partial.
  rows[1].children[0].checked = true;
  rows[1].children[0].listeners.get("change")[0]();
  await exportClick();
  assert.equal(exported.chapters.length, 3);
  assert.equal(lastLink().download, "Example-Story-cache.json");
});

test("empty cache views and exports explain that there is nothing stored", async () => {
  const seriesUrl = "https://www.scribblehub.com/series/411747/story/";
  const { byId, internals } = await loadSidePanel(seriesPageOptions(seriesUrl));
  internals.state.seriesId = "411747";
  await internals.refreshCacheBadges();
  await internals.refreshCacheChapterList();
  assert.equal(byId("cacheChapterList").children[0].textContent, "No cached chapters for this series yet.");
  await internals.handleExportSeriesCache();
  assert.match(byId("statusBanner").textContent, /no cached chapters.*export/i);
});

test("side panel renders story, start point, and filtered TOC state for both page modes", async () => {
  const seriesUrl = "https://www.scribblehub.com/series/411747/story/";
  const { byId, internals } = await loadSidePanel(seriesPageOptions(seriesUrl));
  const state = internals.state;

  state.seriesId = "";
  state.startUrl = null;
  state.startBySeriesIndex = false;
  internals.renderStoryState();
  assert.equal(byId("emptyStateCard").hidden, false);
  internals.setStartPoint({ url: "/chapter/7", label: "Chapter 7: Return" });
  assert.equal(byId("startNumberInput").value, 7);
  state.mode = "chapter";
  state.startUrl = "/chapter/7";
  state.seriesId = "411747";
  state.title = "Example Story";
  state.author = "Example Author";
  state.coverUrl = "https://cdn.example/cover.jpg";
  state.totalChapters = 3;
  state.continueChapterUrl = null;
  state.newestCachedChapter = null;
  internals.renderStoryState();
  assert.equal(byId("pageModeBadge").textContent, "Chapter Tab");
  assert.equal(byId("totalChaptersBadge").hidden, false);
  assert.equal(byId("coverPreview").hidden, false);
  assert.equal(byId("seriesStartBox").hidden, true);

  state.mode = "series";
  state.continueChapterUrl = "/chapter/3";
  state.continueChapterLabel = "Continue at Chapter 3";
  state.tocEntries = [
    { index: 1, title: "Chapter 1: Start", url: "/chapter/1" },
    { index: 2, title: "Interlude", url: "/chapter/2" },
  ];
  state.startUrl = null;
  internals.renderTocDropdown("2");
  assert.equal(byId("tocStartSelect").children.length, 1);
  assert.equal(state.startUrl, "/chapter/2");
  assert.equal(byId("startNumberInput").value, 2);
  internals.renderStoryState();
  assert.equal(byId("pageModeBadge").textContent, "Series Page");
  assert.equal(byId("useContinueChBtn").hidden, false);
  assert.equal(byId("useContinueChBtn").textContent, "Continue at Chapter 3");
});

test("remote runner status restores a changed story and keeps its UI in sync", async () => {
  const seriesUrl = "https://www.scribblehub.com/series/411747/story/";
  const { byId, internals, chips } = await loadSidePanel({
    ...seriesPageOptions(seriesUrl),
    grabPresets: ["100", "200", "300", "500", "all"],
  });
  internals.restoreRunnerContext({
    state: {
      mode: "series", seriesId: "999", seriesUrl: "https://www.scribblehub.com/series/999/story/",
      title: "Restored", author: "Author", startUrl: "/chapter/4", startLabel: "Chapter 4",
      totalChapters: 10, grabAllRemaining: true,
    },
    startNumber: 4, totalToGrab: 300, chunkSize: 5,
    titleOverride: "Override", authorOverride: "Edited Author",
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(internals.state.seriesId, "999");
  assert.equal(byId("titleInput").value, "Override");
  assert.equal(byId("authorInput").value, "Edited Author");
  assert.equal(byId("startNumberInput").value, 4);
  assert.equal(byId("totalToGrabInput").value, 300);
  assert.equal(byId("totalToGrabInput").disabled, true);
  assert.equal(chips.find((chip) => chip.getAttribute("data-grab") === "all").classList.contains("active"), true);
  assert.equal(byId("chunkSizeInput").value, 5);
  assert.equal(byId("cacheChapterFilterInput").value, "");
});

test("side panel handles preference storage failures and keeps safe defaults", async () => {
  const { byId, internals } = await loadSidePanel({
    storageGet: async () => { throw new Error("storage unavailable"); },
    storageSet: async () => { throw new Error("storage unavailable"); },
  });
  byId("chunkSizeInput").value = "bad";
  byId("totalToGrabInput").value = "0";
  byId("delaySecondsInput").value = "1";
  await internals.savePrefs();
  internals.updateVolumePreviewHint();
  assert.equal(internals.state.running, false);
  assert.match(byId("volumePreviewHint").textContent, /^About 1 EPUB \(Ch\. 1–100\) · fits in one EPUB \(target 100 chapters each\) · about /);
});

test("side panel resolves and rejects browser download requests and clears local volumes", async () => {
  const { port, byId, internals } = await loadSidePanel();
  const success = internals.requestBackgroundDownload("blob:one", "one.epub", false);
  const successMessage = port.messages.find((message) => message.type === "DOWNLOAD");
  port.send({ type: "DOWNLOAD_RESULT", requestId: successMessage.requestId, downloadId: 17 });
  assert.equal(await success, 17);

  const failure = internals.requestBackgroundDownload("blob:two", "two.epub", true);
  const failureMessage = port.messages.filter((message) => message.type === "DOWNLOAD").at(-1);
  port.send({ type: "DOWNLOAD_RESULT", requestId: failureMessage.requestId, error: "denied" });
  await assert.rejects(failure, /denied/);

  internals.state.generatedBlobs.push({ filename: "one.epub", blobUrl: "blob:one" });
  internals.clearGeneratedVolumes();
  assert.deepEqual(JSON.parse(JSON.stringify(port.messages.at(-1))), { type: "RUNNER_CLEAR_VOLUMES" });
  assert.equal(internals.state.generatedBlobs.length, 0);
  assert.equal(byId("volumesListWrap").hidden, true);
});

test("side panel cover handling is optional and ignores fetch failures", async () => {
  const { byId, internals } = await loadSidePanel({ fetcher: {
    async fetchBinary(url, options) {
      assert.equal(url, "https://cdn.example/cover.jpg");
      assert.equal(options.referer, "https://www.scribblehub.com/");
      return new Uint8Array([1, 2, 3]);
    },
  } });
  internals.state.coverUrl = "https://cdn.example/cover.jpg";
  byId("optIncludeCover").checked = false;
  assert.equal(await internals.maybeFetchCoverBytes(), null);
  byId("optIncludeCover").checked = true;
  internals.state.seriesUrl = "";
  assert.deepEqual(Array.from(await internals.maybeFetchCoverBytes()), [1, 2, 3]);
  const failed = await loadSidePanel({ fetcher: { async fetchBinary() { throw new Error("cover unavailable"); } } });
  failed.internals.state.coverUrl = "https://cdn.example/cover.jpg";
  failed.byId("optIncludeCover").checked = true;
  assert.equal(await failed.internals.maybeFetchCoverBytes(), null);
});

test("manual URLs, custom starts, grab presets, and setting changes update the panel state", async () => {
  const seriesUrl = "https://www.scribblehub.com/series/411747/story/";
  const fetched = [];
  const { port, byId, chips, internals, locks } = await loadSidePanel(seriesPageOptions(seriesUrl, {
    grabPresets: ["100", "all"],
    fetcher: {
      async fetchDocument(url, options) { fetched.push({ url, options }); return { html: "manual" }; },
      async clearNavigationHeaders() {},
    },
  }));

  byId("manualUrlInput").value = "https://example.com/invalid";
  await byId("loadManualUrlBtn").listeners.get("click")[0]();
  assert.match(byId("statusBanner").textContent, /valid scribblehub.com/);

  byId("manualUrlInput").value = seriesUrl;
  await byId("loadManualUrlBtn").listeners.get("click")[0]();
  assert.equal(fetched[0].url, seriesUrl);
  assert.equal(fetched[0].options.skipRateLimit, true);
  assert.equal(locks.held.size, 0);
  assert.equal(internals.state.mode, "series");

  byId("toggleCustomUrlBtn").listeners.get("click")[0]();
  assert.equal(byId("customStartUrlWrap").hidden, true);
  byId("customStartUrlInput").value = "https://www.scribblehub.com/read/story/chapter/3/";
  byId("applyCustomStartBtn").listeners.get("click")[0]();
  assert.equal(internals.state.startUrl, "https://www.scribblehub.com/read/story/chapter/3/");
  assert.match(byId("startChapterLabel").textContent, /Custom chapter/);
  assert.equal(byId("customStartUrlWrap").hidden, true);

  chips[1].listeners.get("click")[0]();
  assert.equal(internals.state.grabAllRemaining, true);
  assert.equal(byId("totalToGrabInput").disabled, true);
  chips[0].listeners.get("click")[0]();
  assert.equal(internals.state.grabAllRemaining, false);
  assert.equal(byId("totalToGrabInput").value, "100");

  byId("totalToGrabInput").listeners.get("change")[0]();
  assert.equal(internals.state.grabAllRemaining, false);
  byId("startNumberInput").value = "2";
  byId("startNumberInput").listeners.get("change")[0]();
  assert.equal(internals.state.startBySeriesIndex, true);
  byId("titleInput").value = "Edited Story";
  byId("titleInput").listeners.get("input")[0]();
  byId("authorInput").value = "Edited Author";
  byId("authorInput").listeners.get("input")[0]();
  assert.equal(internals.state.title, "Edited Story");
  assert.equal(internals.state.author, "Edited Author");
});

test("background progress and generated volume actions remain synchronised", async () => {
  const seriesUrl = "https://www.scribblehub.com/series/411747/story/";
  const { port, byId, internals } = await loadSidePanel(seriesPageOptions(seriesUrl));
  internals.applyRemoteRunStatus({
    running: true,
    countText: "2 / 4",
    detail: "Fetching chapter 2…",
    progressPercent: 50,
    eta: "· ETA ~1m",
    waitVisible: true,
    wait: "2.0s",
    volumes: [{ filename: "Story.epub", url: "blob:background" }],
  });
  assert.equal(byId("progressCountText").textContent, "2 / 4");
  assert.equal(byId("progressBarFill").style.width, "50%");
  assert.equal(byId("etaText").hidden, false);
  assert.equal(byId("waitCountdownText").hidden, false);
  assert.equal(byId("volumesListWrap").hidden, false);
  assert.equal(byId("volumesList").children.length, 1);

  const saveAgain = byId("volumesList").children[0].children[1];
  saveAgain.listeners.get("click")[0]();
  const download = port.messages.filter((message) => message.type === "DOWNLOAD").at(-1);
  port.send({ type: "DOWNLOAD_RESULT", requestId: download.requestId, downloadId: 77 });
  internals.applyRemoteRunStatus({ running: false, detail: "Finished", volumes: [] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(byId("stopRunBtn").hidden, true);
  assert.equal(byId("volumesListWrap").hidden, true);
});

test("repacking reports an empty cache and downloads EPUBs from cached chapters", async () => {
  const seriesUrl = "https://www.scribblehub.com/series/411747/story/";
  const chapter = {
    seriesId: "411747", chapterId: "1", title: "Chapter 1: First",
    url: "https://www.scribblehub.com/read/story/chapter/1/", rawContentHtml: "<p>First</p>",
  };
  let chapterRecords = [];
  const { port, byId, internals } = await loadSidePanel(seriesPageOptions(seriesUrl, {
    cache: {
      async getSeries() { return null; },
      async getChaptersForSeries() { return chapterRecords; },
      async countChaptersForSeries() { return chapterRecords.length; },
      async saveSeries() {},
    },
    chunkChaptersIntoVolumes: (chapters) => [{
      bookTitle: "Story", filename: "Story.epub", volumeIndex: 1, chapters,
    }],
    buildEpubBytes: async () => new Uint8Array([1, 2]),
  }));
  await internals.handleRepackCached();
  assert.match(byId("statusBanner").textContent, /No cached chapters/);

  chapterRecords = [chapter];
  const repacking = internals.handleRepackCached();
  await new Promise((resolve) => setImmediate(resolve));
  const download = port.messages.find((message) => message.type === "DOWNLOAD");
  assert.equal(download.filename, "Story.epub");
  port.send({ type: "DOWNLOAD_RESULT", requestId: download.requestId, downloadId: 81 });
  await repacking;
  assert.match(byId("statusBanner").textContent, /Re-packed 1 chapter\(s\) into 1 EPUB volume/);
});

test("repacking skips cached URL variants by selected TOC chapter identity", async () => {
  const seriesUrl = "https://www.scribblehub.com/series/411747/story/";
  const chapter = {
    seriesId: "411747", chapterId: "2", title: "Announcement!",
    url: "https://www.scribblehub.com/read/story/chapter/2/?cached=1", rawContentHtml: "<p>Announcement</p>",
  };
  let epubChapters = null;
  const { byId, internals } = await loadSidePanel(seriesPageOptions(seriesUrl, {
    cache: {
      async getChaptersForSeries() { return [chapter]; },
      async countChaptersForSeries() { return 1; },
    },
    chunkChaptersIntoVolumes: (chapters) => [{
      bookTitle: "Story", filename: "Story.epub", volumeIndex: 1, chapters,
    }],
    buildEpubBytes: async ({ chapters }) => {
      epubChapters = chapters;
      return new Uint8Array([1]);
    },
  }));
  internals.state.tocEntries = [{
    seriesId: "411747", chapterId: "2", title: "Announcement!",
    url: "https://www.scribblehub.com/read/story/chapter/2/",
  }];
  internals.state.skippedChapterUrls = new Set([internals.state.tocEntries[0].url]);

  await internals.handleRepackCached();

  assert.equal(epubChapters, null, "the fully skipped volume should not be built");
  assert.match(byId("statusBanner").textContent, /Re-packed 0 chapter\(s\) into 0 EPUB volume\(s\); 1 selected chapter\(s\) skipped/);
});

test("repacking passes edited split positions to the volume chunker", async () => {
  const seriesUrl = "https://www.scribblehub.com/series/411747/story/";
  const cachedChapters = Array.from({ length: 20 }, (_, index) => ({
    seriesId: "411747",
    chapterId: String(index + 1),
    title: `Chapter ${index + 1}: Story`,
    url: `https://www.scribblehub.com/read/story/chapter/${index + 1}/`,
    rawContentHtml: `<p>Chapter ${index + 1}</p>`,
  }));
  let chunkOptions;
  const { byId, internals } = await loadSidePanel(seriesPageOptions(seriesUrl, {
    cache: {
      async getChaptersForSeries() { return cachedChapters; },
      async countChaptersForSeries() { return cachedChapters.length; },
    },
    chunkChaptersIntoVolumes: (_chapters, options) => {
      chunkOptions = options;
      return [];
    },
  }));
  byId("chunkSizeInput").value = "10";
  byId("volumeBreaksInput").value = "6, 15";
  internals.state.tocEntries = cachedChapters.map((chapter, index) => ({
    ...chapter, index: index + 1,
  }));
  internals.state.startUrl = cachedChapters[0].url;

  await internals.handleRepackCached();

  assert.deepEqual(Array.from(chunkOptions.manualBreaks), [6, 15]);
});

test("repacking a partial cache keeps only split positions within that cache", async () => {
  const seriesUrl = "https://www.scribblehub.com/series/411747/story/";
  const cachedChapters = Array.from({ length: 10 }, (_, index) => ({
    seriesId: "411747",
    chapterId: String(index + 1),
    title: `Chapter ${index + 1}: Story`,
    url: `https://www.scribblehub.com/read/story/chapter/${index + 1}/`,
    rawContentHtml: `<p>Chapter ${index + 1}</p>`,
  }));
  let chunkOptions;
  const { byId, internals } = await loadSidePanel(seriesPageOptions(seriesUrl, {
    cache: {
      async getChaptersForSeries() { return cachedChapters; },
      async countChaptersForSeries() { return cachedChapters.length; },
    },
    chunkChaptersIntoVolumes: (_chapters, options) => {
      chunkOptions = options;
      return [];
    },
  }));
  byId("chunkSizeInput").value = "10";
  byId("volumeBreaksInput").value = "6, 15";
  internals.state.tocEntries = Array.from({ length: 20 }, (_, index) => ({
    seriesId: "411747", chapterId: String(index + 1), index: index + 1,
    url: `https://www.scribblehub.com/read/story/chapter/${index + 1}/`,
  }));
  internals.state.startUrl = internals.state.tocEntries[0].url;

  await internals.handleRepackCached();

  assert.deepEqual(Array.from(chunkOptions.manualBreaks), [6]);
  assert.match(byId("statusBanner").textContent, /Re-packed 10 chapter/);
});

test("repacking maps split positions from the selected start onto cached chapter identities", async () => {
  const seriesUrl = "https://www.scribblehub.com/series/411747/story/";
  const cachedChapters = Array.from({ length: 20 }, (_, index) => ({
    seriesId: "411747", chapterId: String(index + 1), title: `Chapter ${index + 1}`,
    url: `https://www.scribblehub.com/read/story/chapter/${index + 1}/`,
    rawContentHtml: "<p>Story</p>",
  }));
  let chunkOptions;
  const { byId, internals } = await loadSidePanel(seriesPageOptions(seriesUrl, {
    cache: {
      async getChaptersForSeries() { return cachedChapters; },
      async countChaptersForSeries() { return cachedChapters.length; },
    },
    chunkChaptersIntoVolumes: (_chapters, options) => {
      chunkOptions = options;
      return [];
    },
  }));
  internals.state.tocEntries = cachedChapters.map((chapter, index) => ({ ...chapter, index: index + 1 }));
  internals.state.startUrl = cachedChapters[10].url;
  byId("totalToGrabInput").value = "8";
  byId("chunkSizeInput").value = "10";
  byId("volumeBreaksInput").value = "3, 8";

  await internals.handleRepackCached();

  assert.deepEqual(Array.from(chunkOptions.manualBreaks), [13, 18]);
});

test("a run uses the story and settings from when Start was clicked", async () => {
  let releaseSave;
  const { port, byId, internals } = await loadSidePanel({
    storageSet: () => new Promise((resolve) => { releaseSave = resolve; }),
  });
  internals.state.mode = "series";
  internals.state.seriesId = "series-a";
  internals.state.seriesUrl = "https://www.scribblehub.com/series/series-a/story/";
  internals.state.startUrl = "https://www.scribblehub.com/read/story-a/chapter/1/";
  internals.state.skippedChapterUrls = new Set(["/chapter/a"]);
  byId("chunkSizeInput").value = "40";
  const starting = internals.launchBackgroundRun();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(byId("startRunBtn").disabled, true);

  internals.restoreRunnerContext({
    state: { seriesId: "series-b", mode: "series", title: "Story B", tocEntries: [] },
    skipUrls: ["/chapter/b"],
  });
  byId("chunkSizeInput").value = "25";
  releaseSave();
  await starting;

  const start = port.messages.find((message) => message.type === "START_RUN");
  assert.equal(start.config.state.seriesId, "series-a");
  assert.deepEqual(Array.from(start.config.skipUrls), ["/chapter/a"]);
  assert.equal(start.config.chunkSize, 40);
});
test("re-packing uses the story and settings from when it was clicked", async () => {
  let resolveCachedChapters;
  const cacheReads = [];
  const chunkCalls = [];
  const panel = await loadSidePanel({
    cache: {
      getChaptersForSeries: (seriesId) => {
        cacheReads.push(seriesId);
        if (cacheReads.length > 1) return Promise.resolve([]);
        return new Promise((resolve) => { resolveCachedChapters = resolve; });
      },
    },
    chunkChaptersIntoVolumes: (chapters, options) => {
      chunkCalls.push({ chapters, options });
      return [];
    },
  });
  panel.internals.state.seriesId = "series-a";
  panel.internals.state.mode = "series";
  panel.internals.state.title = "Story A";
  panel.internals.state.seriesUrl = "https://www.scribblehub.com/series/series-a/story/";
  panel.internals.state.startUrl = "https://www.scribblehub.com/read/story-a/chapter/1/";
  const repacking = panel.internals.handleRepackCached();
  await new Promise((resolve) => setImmediate(resolve));

  panel.internals.restoreRunnerContext({
    state: { seriesId: "series-b", mode: "series", title: "Story B", tocEntries: [] },
    skipUrls: ["/chapter/b"],
  });
  resolveCachedChapters([{
    seriesId: "series-a", chapterId: "1", title: "Chapter 1",
    url: "https://www.scribblehub.com/read/story-a/chapter/1/", rawContentHtml: "<p>A</p>",
  }]);
  await repacking;

  assert.equal(cacheReads[0], "series-a");
  assert.equal(chunkCalls.length, 1);
  assert.equal(chunkCalls[0].options.seriesTitle, "Story A");
  assert.deepEqual(Array.from(chunkCalls[0].chapters, (chapter) => chapter.omitFromEpub), [false]);
  assert.match(panel.byId("statusBanner").textContent, /Re-packed 1 chapter/);
});

test("tab inspection stops after a background run restores its settings", async () => {
  const seriesUrl = "https://www.scribblehub.com/series/411747/story/";
  let resolveCachedSeries;
  let saves = 0;
  const panel = await loadSidePanel(seriesPageOptions(seriesUrl, {
    tabs: [],
    parseSeriesDocument: () => ({
      seriesId: "411747", seriesUrl, title: "Inspected Story", author: "Author",
      coverUrl: null, description: "", genres: [], totalChapters: 0,
      firstChapterUrl: null, continueChapterUrl: null, continueChapterLabel: null,
    }),
    cache: {
      getSeries: () => new Promise((resolve) => { resolveCachedSeries = resolve; }),
      async getChaptersForSeries() { return []; },
      async saveSeries() { saves += 1; },
    },
  }));

  const inspection = panel.internals.applyParsedDocument({}, seriesUrl);
  await new Promise((resolve) => setImmediate(resolve));
  panel.internals.applyRemoteRunStatus({
    running: true,
    context: {
      runId: "background-run-1",
      state: {
        seriesId: "411747", mode: "series", title: "Background Story", tocEntries: [],
      },
      manualBreaks: [20, 41],
    },
  });
  resolveCachedSeries(null);
  await inspection;

  assert.equal(panel.internals.state.title, "Background Story");
  assert.equal(panel.byId("volumeBreaksInput").value, "20, 41");
  assert.equal(saves, 0, "inspection must not persist over the restored run context");
});

test("a pending chapter inspection cannot replace a newer tab selection", async () => {
  let releaseFirstSave;
  const firstSave = new Promise((resolve) => { releaseFirstSave = resolve; });
  const chapters = {
    first: {
      seriesId: "first", title: "Chapter 1: First", url: "https://www.scribblehub.com/read/first/chapter/1/",
      rawContentHtml: "<p>First</p>",
    },
    second: {
      seriesId: "second", title: "Chapter 7: Second", url: "https://www.scribblehub.com/read/second/chapter/7/",
      rawContentHtml: "<p>Second</p>",
    },
  };
  const panel = await loadSidePanel({
    tabs: [],
    classifyScribbleUrl: (url) => ({ kind: "chapter", canonicalUrl: url }),
    parseChapterDocument: (doc) => chapters[doc.story],
    cache: {
      async saveChapter(chapter) {
        if (chapter.seriesId === "first") await firstSave;
        return chapter;
      },
      async getSeries() { return null; },
      async getChaptersForSeries() { return []; },
    },
  });

  const firstInspection = panel.internals.applyParsedDocument(
    { story: "first" }, chapters.first.url,
  );
  await new Promise((resolve) => setImmediate(resolve));
  await panel.internals.applyParsedDocument({ story: "second" }, chapters.second.url);
  releaseFirstSave();
  await firstInspection;

  assert.equal(panel.internals.state.seriesId, "second");
  assert.equal(panel.internals.state.startUrl, chapters.second.url);
  assert.equal(panel.byId("startChapterLabel").textContent, "Chapter 7: Second");
});

test("changing stories swaps in the new story's saved skips before asynchronous cache hydration", async () => {
  const seriesUrl = "https://www.scribblehub.com/series/series-b/story-b/";
  let resolveCachedSeries;
  const panel = await loadSidePanel(seriesPageOptions(seriesUrl, {
    tabs: [],
    classifyScribbleUrl: (url) => ({ kind: "series", canonicalUrl: url, seriesId: "series-b" }),
    parseSeriesDocument: () => ({
      seriesId: "series-b", seriesUrl, title: "Story B", author: "Author",
      coverUrl: null, description: "", genres: [], totalChapters: 0,
      firstChapterUrl: null, continueChapterUrl: null, continueChapterLabel: null,
    }),
    cache: {
      getSeries: () => new Promise((resolve) => { resolveCachedSeries = resolve; }),
      async getChaptersForSeries() { return []; },
      async saveSeries() {},
    },
    storageGet: async (keys) => (keys === null
      ? { "skippedChapterUrlsBySeries:series-b": ["/chapter/b"], "skippedChapterUrlsBySeries:series-a": ["/chapter/a"] }
      : { ...keys }),
  }));

  panel.internals.state.seriesId = "series-a";
  panel.internals.state.skippedChapterUrls = new Set(["/chapter/a"]);
  const inspection = panel.internals.applyParsedDocument({}, seriesUrl);

  assert.equal(panel.internals.state.seriesId, "series-b");
  assert.deepEqual(Array.from(panel.internals.state.skippedChapterUrls), ["/chapter/b"]);
  assert.deepEqual(Array.from(panel.internals.buildBackgroundRunConfig().skipUrls), ["/chapter/b"]);

  resolveCachedSeries(null);
  await inspection;

  assert.deepEqual(Array.from(panel.internals.state.skippedChapterUrls), ["/chapter/b"]);
});

test("an idle inspection cannot replace skip settings restored from a running background job", async () => {
  const seriesUrl = "https://www.scribblehub.com/series/411747/story/";
  let releaseCachedSeries;
  let cacheReadStarted;
  const started = new Promise((resolve) => { cacheReadStarted = resolve; });
  const panel = await loadSidePanel(seriesPageOptions(seriesUrl, {
    tabs: [],
    parseSeriesDocument: () => ({
      seriesId: "411747", seriesUrl, title: "Inspected Story", author: "Author",
      coverUrl: null, description: "", genres: [], totalChapters: 0,
      firstChapterUrl: null, continueChapterUrl: null, continueChapterLabel: null,
    }),
    storageGet: async (keys) => (keys === null ? { "skippedChapterUrlsBySeries:411747": ["stale-storage-selection"] } : { ...keys }),
    cache: {
      getSeries: () => {
        cacheReadStarted();
        return new Promise((resolve) => { releaseCachedSeries = resolve; });
      },
      async getChaptersForSeries() { return []; },
      async saveSeries() {},
    },
  }));

  const inspection = panel.internals.applyParsedDocument({}, seriesUrl);
  await started;
  panel.internals.applyRemoteRunStatus({
    running: true,
    context: {
      runId: "background-run-2",
      state: { seriesId: "411747", mode: "series", title: "Background Story", tocEntries: [] },
      manualBreaks: [20, 41],
      skipUrls: ["https://www.scribblehub.com/read/story/chapter/announcement/"],
    },
  });
  releaseCachedSeries(null);
  await inspection;

  assert.equal(panel.internals.state.title, "Background Story");
  assert.deepEqual([...panel.internals.state.skippedChapterUrls], [
    "https://www.scribblehub.com/read/story/chapter/announcement/",
  ]);
  assert.equal(panel.byId("volumeBreaksInput").value, "20, 41");
});
test("TOC loading reports fetch errors and cancellation and always restores controls", async () => {
  const seriesUrl = "https://www.scribblehub.com/series/411747/story/";
  const failed = await loadSidePanel(seriesPageOptions(seriesUrl, {
    fetcher: { async fetchSeriesTocOldestFirst() { throw new Error("TOC unavailable"); }, async clearNavigationHeaders() {} },
  }));
  await runTocLoadWithGrantedOperationLock(failed);
  assert.match(failed.byId("statusBanner").textContent, /TOC load failed: TOC unavailable/);
  assert.equal(failed.byId("progressPanel").hidden, true);
  assert.equal(failed.internals.state.running, false);

  const aborted = await loadSidePanel(seriesPageOptions(seriesUrl, {
    fetcher: {
      async fetchSeriesTocOldestFirst() { throw new DOMException("Aborted", "AbortError"); },
      async clearNavigationHeaders() {},
    },
  }));
  await runTocLoadWithGrantedOperationLock(aborted);
  assert.equal(aborted.byId("statusBanner").textContent, "TOC loading stopped.");
  assert.equal(aborted.byId("loadFullTocBtn").disabled, false);
});

test("TOC cleanup failure still releases the shared operation lock and restores controls", async () => {
  const seriesUrl = "https://www.scribblehub.com/series/411747/story/";
  const panel = await loadSidePanel(seriesPageOptions(seriesUrl, {
    fetcher: {
      async fetchSeriesTocOldestFirst() { return []; },
      async clearNavigationHeaders() { throw new Error("header cleanup unavailable"); },
    },
  }));

  await runTocLoadWithGrantedOperationLock(panel);

  assert.match(panel.byId("statusBanner").textContent, /Could not clear temporary navigation headers/);
  assert.equal(panel.byId("loadFullTocBtn").disabled, false);
  assert.equal(panel.locks.held.size, 0);
});

test("remote story context cannot replace the selected story during a local TOC load", async () => {
  const seriesUrl = "https://www.scribblehub.com/series/411747/story/";
  const { internals } = await loadSidePanel(seriesPageOptions(seriesUrl));
  internals.state.abortController = new AbortController();
  internals.restoreRunnerContext({
    state: { mode: "series", seriesId: "other", seriesUrl: "https://www.scribblehub.com/series/other/story/" },
  });
  assert.equal(internals.state.seriesId, "411747");
});

test("first, continue, cached, and TOC start controls select their corresponding chapters", async () => {
  const seriesUrl = "https://www.scribblehub.com/series/411747/story/";
  const { byId, internals } = await loadSidePanel(seriesPageOptions(seriesUrl));
  const state = internals.state;
  state.mode = "series";
  state.firstChapterUrl = "/chapter/1";
  state.continueChapterUrl = "/chapter/9";
  state.continueChapterLabel = "Continue at 9";
  state.tocEntries = [{ index: 4, title: "Chapter 4", url: "/chapter/4" }];
  byId("useFirstChBtn").listeners.get("click")[0]();
  assert.equal(state.startUrl, "/chapter/1");
  assert.equal(state.startBySeriesIndex, true);
  byId("useContinueChBtn").listeners.get("click")[0]();
  assert.equal(state.startUrl, "/chapter/9");
  assert.equal(state.startBySeriesIndex, false);
  state.newestCachedChapter = { chapterId: "5", title: "Chapter 5", url: "/chapter/5" };
  byId("useCachedChBtn").listeners.get("click")[0]();
  assert.equal(state.startUrl, "/chapter/5");
  byId("tocStartSelect").listeners.get("change")[0]({ target: { value: "0" } });
  assert.equal(state.startUrl, "/chapter/4");
  assert.equal(byId("startNumberInput").value, 4);
});

test("auto-discovered split points are editable run settings", async () => {
  const { byId, internals } = await loadSidePanel();
  const state = internals.state;
  state.seriesId = "series-a";
  state.startUrl = "/chapter/1";
  state.tocEntries = Array.from({ length: 225 }, (_, index) => ({
    index: index + 1,
    title: `Chapter ${index + 1}: Story`,
    url: `/chapter/${index + 1}`,
  }));
  state.tocEntries[96].title = "Interlude – Royalty";
  state.tocEntries[199].title = "Chapter One – New Book";
  byId("totalToGrabInput").value = "225";
  byId("chunkSizeInput").value = "100";
  byId("discoverVolumeBoundariesBtn").listeners.get("click")[0]();

  assert.equal(byId("volumeBreaksInput").value, "96, 199");
  assert.match(byId("volumeBoundaryPreview").textContent, /Interlude.*Interlude – Royalty/);
  assert.match(byId("volumeBoundaryPreview").textContent, /New book.*Chapter One – New Book/);

  byId("volumeBreaksInput").value = "90, 190";
  const config = internals.buildBackgroundRunConfig();
  assert.deepEqual(Array.from(config.manualBreaks), [90, 190]);
});

test("edited split positions may be far apart and positions past the grab are ignored", async () => {
  const { byId, internals } = await loadSidePanel();
  internals.state.seriesId = "series-a";
  byId("totalToGrabInput").value = "300";
  byId("chunkSizeInput").value = "100";
  byId("volumeBreaksInput").value = "250, 417, 77";
  byId("volumeBreaksInput").listeners.get("input")[0]();

  assert.deepEqual(Array.from(internals.buildBackgroundRunConfig().manualBreaks), [77, 250]);
  assert.match(byId("volumeBoundaryPreview").textContent, /1 position\(s\) after chapter 300 are ignored/);
  assert.doesNotMatch(byId("statusBanner").textContent, /split/i);
});

test("the skip list marks where each EPUB in the grab starts", async () => {
  const { byId, internals } = await loadSidePanel({ chunkChaptersIntoVolumes: realChunkChaptersIntoVolumes });
  const state = internals.state;
  state.seriesId = "series-a";
  state.tocEntries = Array.from({ length: 30 }, (_, index) => ({
    index: index + 1,
    title: `Chapter ${index + 1}: Story`,
    url: `/chapter/${index + 1}`,
  }));
  byId("totalToGrabInput").value = "20";
  byId("chunkSizeInput").value = "10";
  internals.setStartPoint({ url: "/chapter/3", label: "#3", startNumber: 3 });

  const markers = () => byId("skipChapterList").children
    .filter((child) => child.className === "skip-split-marker")
    .map((marker) => marker.textContent);
  const rowBefore = (text) => {
    const children = byId("skipChapterList").children;
    return children[children.findIndex((child) => child.textContent === text) + 1].children[1].textContent;
  };
  assert.deepEqual(markers(), ["EPUB 1 starts here", "EPUB 2 starts here"]);
  assert.equal(rowBefore("EPUB 2 starts here"), "#13 · Chapter 13: Story");

  byId("volumeBreaksInput").value = "5";
  byId("volumeBreaksInput").listeners.get("input")[0]();
  assert.deepEqual(markers(), ["EPUB 1 starts here", "EPUB 2 starts here", "EPUB 3 starts here"]);
  assert.equal(rowBefore("EPUB 2 starts here"), "#8 · Chapter 8: Story");
  assert.equal(rowBefore("EPUB 3 starts here"), "#18 · Chapter 18: Story");

  // Markers follow the runner's numbering: a fully skipped volume produces no EPUB, and a
  // marker moves to its volume's first chapter that is not skipped. Ticking a box refreshes them.
  const tick = (url) => {
    const checkbox = makeElement();
    checkbox.checked = true;
    checkbox.dataset.chapterUrl = url;
    return byId("skipChapterList").listeners.get("change")[0]({ target: checkbox });
  };
  await tick("/chapter/3");
  assert.equal(rowBefore("EPUB 1 starts here"), "#4 · Chapter 4: Story");
  for (let chapter = 8; chapter <= 17; chapter += 1) await tick(`/chapter/${chapter}`);
  assert.deepEqual(markers(), ["EPUB 1 starts here", "EPUB 2 starts here"]);
  assert.equal(rowBefore("EPUB 2 starts here"), "#18 · Chapter 18: Story");
});

test("the chapter dropdown shows a start typed as a number before titles loaded", async () => {
  const { byId, internals, createdElements } = await loadSidePanel();
  internals.state.tocEntries = Array.from({ length: 5 }, (_, index) => ({
    index: index + 1,
    title: `Chapter ${index + 1}: Story`,
    url: `/chapter/${index + 1}`,
  }));
  internals.state.startUrl = null;
  internals.state.startBySeriesIndex = true;
  byId("startNumberInput").value = "3";

  internals.renderTocDropdown("", { selectFallback: false });

  const selected = createdElements.filter((element) => element.tagName === "option" && element.selected);
  assert.deepEqual(selected.map((option) => option.value), ["2"]);
  assert.equal(internals.state.startUrl, null);
});

test("discovery actions load the chapter list when needed without moving the start", async () => {
  const seriesUrl = "https://www.scribblehub.com/series/411747/story/";
  const entries = Array.from({ length: 3 }, (_, index) => ({
    index: index + 1,
    title: index === 1 ? "Announcement: Break" : `Chapter ${index + 1}: Story`,
    url: `https://www.scribblehub.com/read/story/chapter/${index + 1}/`,
  }));
  let tocLoads = 0;
  const panel = await loadSidePanel(seriesPageOptions(seriesUrl, {
    fetcher: {
      async fetchSeriesTocOldestFirst() {
        tocLoads += 1;
        return entries;
      },
      async clearNavigationHeaders() {},
    },
  }));
  const { byId, internals } = panel;
  internals.setStartPoint({ url: entries[2].url, label: "Chapter 3", startNumber: 3 });

  await byId("findAnnouncementChaptersBtn").listeners.get("click")[0]();

  assert.equal(tocLoads, 1);
  assert.equal(internals.state.startUrl, entries[2].url);
  assert.deepEqual(Array.from(internals.state.skippedChapterUrls), [entries[1].url]);

  await internals.autoDiscoverVolumeBoundaries();
  assert.equal(tocLoads, 1, "an already-loaded chapter list is reused");

  internals.state.tocEntries = [];
  internals.state.seriesUrl = "";
  await internals.autoDiscoverVolumeBoundaries();
  assert.equal(tocLoads, 1);
  assert.match(byId("statusBanner").textContent, /series page/);
});

test("all-remaining split discovery stays within the runner's 5,000-chapter limit", async () => {
  const { byId, internals } = await loadSidePanel();
  internals.state.seriesId = "series-a";
  internals.state.startUrl = "/chapter/1";
  internals.state.grabAllRemaining = true;
  internals.state.tocEntries = Array.from({ length: 6000 }, (_, index) => ({
    index: index + 1,
    title: `Chapter ${index + 1}: Story`,
    url: `/chapter/${index + 1}`,
  }));

  internals.autoDiscoverVolumeBoundaries();

  const breaks = byId("volumeBreaksInput").value.split(",").map(Number);
  assert.equal(breaks.length, 49);
  assert.ok(breaks.every((position) => position <= 5000));
  assert.equal(breaks.at(-1), 4900);
});

test("announcement discovery selects per-series chapters to skip and clears the selection", async () => {
  const { byId, internals, savedPrefs } = await loadSidePanel();
  const state = internals.state;
  state.seriesId = "series-a";
  state.tocEntries = [
    { index: 1, title: "Chapter 1: Story", url: "/chapter/1" },
    { index: 2, title: "Announcement! Bite the Stars", url: "/chapter/2" },
  ];
  await byId("findAnnouncementChaptersBtn").listeners.get("click")[0]();

  assert.equal(byId("skipChapterSelectionSummary").textContent, "1 skipped");
  assert.equal(byId("skipChapterList").children[1].children[0].checked, true);
  assert.deepEqual(Array.from(internals.buildBackgroundRunConfig().skipUrls), ["/chapter/2"]);
  assert.deepEqual(Array.from(savedPrefs["skippedChapterUrlsBySeries:series-a"]), ["/chapter/2"]);

  await byId("clearSkippedChaptersBtn").listeners.get("click")[0]();
  assert.equal(byId("skipChapterSelectionSummary").textContent, "0 skipped");
  assert.deepEqual(Array.from(internals.buildBackgroundRunConfig().skipUrls), []);
});

test("each story opens with its saved skips, and another panel's changes reach the open story", async () => {
  const { chrome, internals } = await loadSidePanel({
    storageGet: async (keys) => (keys === null
      ? { "skippedChapterUrlsBySeries:series-a": ["/chapter/a"], "skippedChapterUrlsBySeries:series-b": ["/chapter/b"], chunkSize: 50 }
      : { ...keys }),
  });
  internals.state.seriesId = "series-a";
  internals.resetSkippedChapterSelectionForStoryChange("");
  assert.deepEqual(Array.from(internals.state.skippedChapterUrls), ["/chapter/a"]);

  chrome.storage.onChanged.emit({ "skippedChapterUrlsBySeries:series-b": { newValue: ["/chapter/b2"] } }, "local");
  assert.deepEqual(Array.from(internals.state.skippedChapterUrls), ["/chapter/a"]);
  chrome.storage.onChanged.emit({ "skippedChapterUrlsBySeries:series-a": { newValue: ["/chapter/a2"] } }, "local");
  assert.deepEqual(Array.from(internals.state.skippedChapterUrls), ["/chapter/a2"]);
  chrome.storage.onChanged.emit({ "skippedChapterUrlsBySeries:series-a": { newValue: ["/elsewhere"] } }, "session");
  assert.deepEqual(Array.from(internals.state.skippedChapterUrls), ["/chapter/a2"]);

  internals.state.seriesId = "series-b";
  internals.resetSkippedChapterSelectionForStoryChange("series-a");
  assert.deepEqual(Array.from(internals.state.skippedChapterUrls), ["/chapter/b2"]);
});
test("a run includes a skip change whose save is still in progress", async () => {
  let releaseSkipSave;
  const { port, byId, internals } = await loadSidePanel({
    storageSet: (values) => values["skippedChapterUrlsBySeries:series-a"]
      ? new Promise((resolve) => { releaseSkipSave = resolve; })
      : Promise.resolve(),
  });
  internals.state.mode = "series";
  internals.state.seriesId = "series-a";
  internals.state.seriesUrl = "https://www.scribblehub.com/series/series-a/story/";
  internals.state.startUrl = "https://www.scribblehub.com/read/story-a/chapter/1/";

  const checkbox = makeElement();
  checkbox.checked = true;
  checkbox.dataset.chapterUrl = "/chapter/announcement";
  const saving = byId("skipChapterList").listeners.get("change")[0]({ target: checkbox });
  await internals.launchBackgroundRun();
  releaseSkipSave();
  await saving;

  const startMessage = port.messages.find((message) => message.type === "START_RUN");
  assert.deepEqual(Array.from(startMessage.config.skipUrls), ["/chapter/announcement"]);
});

test("skip saves capture the initiating series and keep series settings independent", async () => {
  const { internals, savedPrefs } = await loadSidePanel();
  internals.state.seriesId = "series-a";
  internals.state.skippedChapterUrls = new Set(["/chapter/a"]);
  const savingA = internals.saveSkippedChapterUrls();
  internals.state.seriesId = "series-b";
  internals.state.skippedChapterUrls = new Set(["/chapter/b"]);
  const savingB = internals.saveSkippedChapterUrls();
  await Promise.all([savingA, savingB]);

  assert.deepEqual(Array.from(savedPrefs["skippedChapterUrlsBySeries:series-a"]), ["/chapter/a"]);
  assert.deepEqual(Array.from(savedPrefs["skippedChapterUrlsBySeries:series-b"]), ["/chapter/b"]);
});

test("extension update handles a denied lock and an explicit force install", async () => {
  const denied = await loadSidePanel({
    checkLatestRelease: async () => assert.fail("Must not check releases without the lock"),
  });
  // Another context (for example, the runner) holds the lock.
  denied.locks.held.add("scribble-epub-operation");
  await denied.byId("updateExtBtn").listeners.get("click")[0]({ shiftKey: false });
  assert.match(denied.byId("statusBanner").textContent, /in progress/);

  let installOptions;
  const install = await loadSidePanel({
    checkLatestRelease: async () => ({ latestVersion: "0.2.0", currentVersion: "0.1.20", updateAvailable: true }),
    downloadAndInstallLatestUpdate: async (options) => { installOptions = options; },
  });
  // A successful install keeps the lock until reload, so the handler does not settle.
  install.byId("updateExtBtn").listeners.get("click")[0]({ shiftKey: true });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(installOptions.forcePickFolder, true);
  assert.equal(typeof installOptions.onStatus, "function");
});

test("a worker that stops answering rejects a pending download request", async () => {
  const { internals, port } = await loadSidePanel();
  const download = internals.requestBackgroundDownload("blob:pending", "pending.epub");
  port.onDisconnect.emit();
  await assert.rejects(download, /Receiving end does not exist/);
});
test("newest cached chapter follows chapter IDs when book chapter numbers restart", async () => {
  const seriesUrl = "https://www.scribblehub.com/series/411747/story/";
  const chapters = [
    { chapterId: "900", title: "Chapter 3: Book Two", url: "/chapter/900" },
    { chapterId: "100", title: "Chapter 50: Book One", url: "/chapter/100" },
    { chapterId: "450", title: "Chapter 49: Book One", url: "/chapter/450" },
  ];
  const { internals } = await loadSidePanel({
    ...seriesPageOptions(seriesUrl),
    cache: { getChaptersForSeries: async () => chapters },
  });
  internals.state.seriesId = "411747";
  const newest = await internals.refreshNewestCachedChapter();
  assert.equal(newest.chapterId, "900");
  assert.equal(internals.state.newestCachedChapter.chapterId, "900");
});
test("the cached chapter list follows chapter IDs when book chapter numbers restart", async () => {
  const chapters = [
    { chapterId: "900", title: "Chapter 3: Book Two", url: "/chapter/900" },
    { chapterId: "100", title: "Chapter 50: Book One", url: "/chapter/100" },
    { chapterId: "450", title: "Interlude", url: "/chapter/450" },
  ];
  const { byId, internals } = await loadSidePanel({ cache: { getChaptersForSeries: async () => chapters } });
  internals.state.seriesId = "411747";

  await internals.refreshCacheChapterList();

  assert.deepEqual(
    byId("cacheChapterList").children.map((row) => row.children[1].textContent),
    ["Chapter 50: Book One", "Interlude", "Chapter 3: Book Two"]
  );
});
test("wait countdown callback shows a formatted delay and hides at zero", async () => {
  const { byId, internals } = await loadSidePanel();
  const countdown = byId("waitCountdownText");
  const waitTime = countdown.querySelector(".wait-time");

  internals.fetcher.config.onWaitTick(4750);
  assert.equal(countdown.hidden, false);
  assert.equal(waitTime.textContent, "4.8s");

  internals.fetcher.config.onWaitTick(0);
  assert.equal(countdown.hidden, true);
  assert.equal(waitTime.textContent, "4.8s");
});

test("side panel helper branches handle empty cache states and tab inspection failures", async () => {
  const seriesUrl = "https://www.scribblehub.com/series/411747/story/";
  const { byId, chrome, internals } = await loadSidePanel(seriesPageOptions(seriesUrl));
  internals.state.seriesId = "";
  internals.state.newestCachedChapter = { chapterId: "4", title: "Interlude", url: "/chapter/4" };
  assert.equal(internals.getCachedChapterStartNumber({ url: "/chapter/4" }), null);
  await internals.refreshNewestCachedChapter();
  assert.equal(internals.state.newestCachedChapter, null);
  assert.equal(await internals.handleExportSeriesCache(), undefined);
  internals.showBanner("visible", "error");
  internals.showBanner("");
  assert.equal(byId("statusBanner").hidden, true);
  assert.deepEqual(JSON.parse(JSON.stringify(toCleanerOptions(internals.buildBackgroundRunConfig().options))), {
    removeAuthorNotes: true, cleanDividersForTts: true, flattenTablesForTts: true,
    dedupeTitleHeading: true, unwrapSpoilers: true,
  });

  chrome.tabs.query = async () => [];
  await internals.detectActiveTab({ silentIfNonScribble: false });
  assert.match(byId("statusBanner").textContent, /No active browser tab/);
  chrome.tabs.query = async () => [{ id: 9, url: "https://www.scribblehub.com/series/411747/story/" }];
  chrome.scripting.executeScript = async () => { throw new Error("tab access denied"); };
  await internals.detectActiveTab({ silentIfNonScribble: false });
  assert.match(byId("statusBanner").textContent, /Could not inspect tab: tab access denied/);
});

test("tab inspection compares the injected page URL with the active run story", async () => {
  const firstUrl = "https://www.scribblehub.com/series/1/first/";
  const navigatedUrl = "https://www.scribblehub.com/series/2/second/";
  const { chrome, internals } = await loadSidePanel(seriesPageOptions(firstUrl, {
    classifyScribbleUrl: (url) => {
      if (url === firstUrl) return { kind: "series", canonicalUrl: firstUrl, seriesId: "1" };
      if (url === navigatedUrl) return { kind: "series", canonicalUrl: navigatedUrl, seriesId: "2" };
      return { kind: "other" };
    },
    parseSeriesDocument: (_doc, url) => ({
      seriesId: url === navigatedUrl ? "2" : "1", seriesUrl: url,
      title: "Story", author: "Author", coverUrl: null, description: "", genres: [],
      totalChapters: 0, firstChapterUrl: null, continueChapterUrl: null, continueChapterLabel: null,
    }),
  }));
  internals.applyRemoteRunStatus({ running: true, context: { state: { seriesId: "1" } } });
  internals.state.running = false;
  chrome.tabs.query = async () => [{ id: 9, url: firstUrl }];
  chrome.scripting.executeScript = async () => [{ result: { href: navigatedUrl, html: "<html>second story</html>" } }];

  await internals.detectActiveTab();

  assert.equal(internals.state.seriesId, "1");
  internals.applyRemoteRunStatus({ running: true });
  internals.state.running = false;
  await internals.detectActiveTab();
  assert.equal(internals.state.seriesId, "1");
});

test("restoring a background run restores its TOC and user-selected settings", async () => {
  const { byId, internals } = await loadSidePanel();
  await new Promise((resolve) => setImmediate(resolve));
  internals.state.seriesId = "123";
  const tocEntries = [{ title: "Interlude", url: "https://www.scribblehub.com/read/example/chapter/2/" }];

  internals.restoreRunnerContext({
    state: { seriesId: "123", mode: "series", title: "Example", tocEntries },
    startNumber: 2,
    totalToGrab: 50,
    chunkSize: 25,
    manualBreaks: [20, 41],
    skipUrls: ["https://www.scribblehub.com/read/example/chapter/3/"],
    delaySeconds: 3.5,
    options: { removeAuthorNotes: false, cleanDividers: false, flattenTables: true, includeCover: false },
  });

  assert.deepEqual(JSON.parse(JSON.stringify(internals.state.tocEntries)), tocEntries);
  assert.equal(byId("tocPickerWrap").hidden, false);
  assert.equal(byId("delaySecondsInput").value, 3.5);
  assert.equal(byId("optRemoveAuthorNotes").checked, false);
  assert.equal(byId("optCleanDividers").checked, false);
  assert.equal(byId("optFlattenTables").checked, true);
  assert.equal(byId("optIncludeCover").checked, false);
  assert.equal(byId("volumeBreaksInput").value, "20, 41");
  assert.deepEqual(Array.from(internals.state.skippedChapterUrls), ["https://www.scribblehub.com/read/example/chapter/3/"]);
});

test("starting without a chosen chapter explains how to select a start point", async () => {
  const { byId, internals } = await loadSidePanel();
  internals.state.mode = "chapter";
  internals.state.seriesUrl = "";
  internals.state.startUrl = null;
  await internals.launchBackgroundRun();
  assert.match(byId("statusBanner").textContent, /Choose a starting chapter first/);
});

test("a lock request that fails is reported instead of throwing from update and load handlers", async () => {
  const seriesUrl = "https://www.scribblehub.com/series/411747/story/";
  const failingLocks = { held: new Set(), request: async () => { throw new Error("locks unavailable"); } };
  const panel = await loadSidePanel({
    ...seriesPageOptions(seriesUrl),
    locks: failingLocks,
    checkLatestRelease: async () => assert.fail("Must not check releases without the lock"),
  });
  const { byId, internals } = panel;

  await byId("updateExtBtn").listeners.get("click")[0]({ shiftKey: false });
  assert.match(byId("statusBanner").textContent, /Could not reserve the extension.*locks unavailable/);
  assert.equal(byId("startRunBtn").disabled, false);

  byId("manualUrlInput").value = seriesUrl;
  byId("statusBanner").textContent = "";
  await byId("loadManualUrlBtn").listeners.get("click")[0]();
  assert.match(byId("statusBanner").textContent, /Could not reserve the extension.*locks unavailable/);
  assert.equal(byId("loadManualUrlBtn").disabled, false);

  internals.state.seriesUrl = seriesUrl;
  byId("statusBanner").textContent = "";
  assert.equal(await internals.handleLoadFullToc(), false);
  assert.match(byId("statusBanner").textContent, /Could not reserve the extension.*locks unavailable/);
  assert.equal(byId("startRunBtn").disabled, false);
});

test("typing a start chapter number keeps the saved start label in step with the displayed one", async () => {
  const { byId, internals } = await loadSidePanel();
  const state = internals.state;
  state.mode = "series";
  state.firstChapterUrl = "/chapter/1";
  state.tocEntries = [1, 2, 3].map((index) => ({ index, title: `Chapter ${index}`, url: `/chapter/${index}` }));

  const change = () => byId("startNumberInput").listeners.get("change")[0]();
  byId("startNumberInput").value = "3";
  change();
  assert.equal(byId("startChapterLabel").textContent, "#3 — Chapter 3");
  assert.equal(state.startLabel, "#3 — Chapter 3");
  assert.equal(state.startUrl, "/chapter/3");

  byId("startNumberInput").value = "1";
  change();
  assert.equal(state.startLabel, "Chapter 1 (First Chapter)");

  state.tocEntries = [];
  byId("startNumberInput").value = "40";
  change();
  assert.equal(state.startLabel, "Chapter #40 (resolved from TOC on start)");
  assert.equal(state.startUrl, null);
});

test("the skip filter clears when a running job switches the panel to another story", async () => {
  const { byId, internals } = await loadSidePanel();
  internals.state.seriesId = "series-a";
  byId("skipChapterFilterInput").value = "announcement";

  internals.restoreRunnerContext({ state: { seriesId: "series-b", mode: "series", title: "Story B", tocEntries: [] } });

  assert.equal(byId("skipChapterFilterInput").value, "");
});

test("starting a run also disables the manual URL Load button until the start settles", async () => {
  let releaseSave;
  const { byId, internals } = await loadSidePanel({
    storageSet: () => new Promise((resolve) => { releaseSave = resolve; }),
  });
  internals.state.mode = "series";
  internals.state.seriesId = "series-a";
  internals.state.seriesUrl = "https://www.scribblehub.com/series/series-a/story/";
  internals.state.startUrl = "https://www.scribblehub.com/read/story-a/chapter/1/";
  const starting = internals.launchBackgroundRun();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(byId("loadManualUrlBtn").disabled, true);
  assert.equal(byId("startRunBtn").disabled, true);
  assert.equal(byId("updateExtBtn").disabled, true);
  releaseSave();
  await starting;
});

test("a skip change from another panel updates the selection even while a run is active", async () => {
  const { chrome, internals } = await loadSidePanel();
  internals.state.seriesId = "series-a";
  internals.state.skippedChapterUrls = new Set(["/chapter/a"]);
  internals.applyRemoteRunStatus({ running: true, context: { runId: "run-1", state: { seriesId: "series-a" } } });

  chrome.storage.onChanged.emit({ "skippedChapterUrlsBySeries:series-a": { newValue: ["/chapter/a", "/chapter/b"] } }, "local");

  assert.deepEqual(Array.from(internals.state.skippedChapterUrls), ["/chapter/a", "/chapter/b"]);
  internals.applyRemoteRunStatus({ running: false, context: { runId: "run-1", state: { seriesId: "series-a" } } });
  assert.deepEqual(Array.from(internals.buildBackgroundRunConfig().skipUrls), ["/chapter/a", "/chapter/b"]);
});

test("Stop is available while a start is being prepared and cancels it before it is sent", async () => {
  let releaseSave;
  const { port, byId, internals } = await loadSidePanel({
    storageSet: () => new Promise((resolve) => { releaseSave = resolve; }),
  });
  internals.state.mode = "series";
  internals.state.seriesId = "series-a";
  internals.state.seriesUrl = "https://www.scribblehub.com/series/series-a/story/";
  internals.state.startUrl = "https://www.scribblehub.com/read/story-a/chapter/1/";
  byId("stopRunBtn").hidden = true; // hidden in the page until a run starts

  const starting = internals.launchBackgroundRun();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(byId("stopRunBtn").hidden, false);

  byId("stopRunBtn").listeners.get("click")[0]();
  releaseSave();
  await starting;

  assert.equal(port.messages.some((message) => message.type === "START_RUN"), false);
  assert.ok(port.messages.some((message) => message.type === "STOP_RUN"));
  assert.match(byId("statusBanner").textContent, /start cancelled/i);
  assert.equal(byId("stopRunBtn").hidden, true);
  assert.equal(byId("startRunBtn").disabled, false);
});

test("an idle runner status arriving mid-start does not hide Stop", async () => {
  let releaseSave;
  const { byId, internals } = await loadSidePanel({
    storageSet: () => new Promise((resolve) => { releaseSave = resolve; }),
  });
  internals.state.mode = "series";
  internals.state.seriesId = "series-a";
  internals.state.seriesUrl = "https://www.scribblehub.com/series/series-a/story/";
  internals.state.startUrl = "https://www.scribblehub.com/read/story-a/chapter/1/";
  byId("stopRunBtn").hidden = true;

  const starting = internals.launchBackgroundRun();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(byId("stopRunBtn").hidden, false);

  internals.applyRemoteRunStatus({ running: false });
  assert.equal(byId("stopRunBtn").hidden, false);

  byId("stopRunBtn").listeners.get("click")[0]();
  releaseSave();
  await starting;
  assert.equal(byId("stopRunBtn").hidden, true);
});

test("a numeric start preserved by discovery is not replaced by the first chapter on restore", async () => {
  const seriesUrl = "https://www.scribblehub.com/series/411747/story/";
  const { byId, internals } = await loadSidePanel(seriesPageOptions(seriesUrl));
  internals.state.tocEntries = Array.from({ length: 5 }, (_, i) => ({
    index: i + 1, title: `Chapter ${i + 1}`, url: `https://www.scribblehub.com/read/story/chapter/${i + 1}/`,
  }));
  internals.state.startUrl = null;
  internals.state.startBySeriesIndex = true;
  byId("startNumberInput").value = "3";

  internals.renderTocDropdown("");

  assert.equal(internals.state.startUrl, null);
  assert.equal(internals.state.startBySeriesIndex, true);
  assert.equal(byId("tocStartSelect").children.filter((option) => option.selected).map((option) => option.value).join(), "2");
});

test("skips changed during a run apply to the panel's next run once it ends", async () => {
  const skipKey = "skippedChapterUrlsBySeries:411747";
  const { internals } = await loadSidePanel({
    storageGet: async (keys) => (keys === null ? { [skipKey]: ["/a", "/b"] } : { ...keys }),
  });
  const context = { runId: "run-1", state: { seriesId: "411747", tocEntries: [] }, skipUrls: ["/a"] };

  internals.applyRemoteRunStatus({ running: true, context });
  assert.deepEqual(Array.from(internals.state.skippedChapterUrls), ["/a"]);

  internals.applyRemoteRunStatus({ running: false, context });
  assert.deepEqual(Array.from(internals.state.skippedChapterUrls), ["/a", "/b"]);
  assert.deepEqual(Array.from(internals.buildBackgroundRunConfig().skipUrls), ["/a", "/b"]);
});

test("a late START_RUN reply does not overwrite a newer completed status", async () => {
  let releaseStart;
  const { byId, chrome, internals } = await loadSidePanel();
  const answer = chrome.runtime.sendMessage;
  chrome.runtime.sendMessage = (message) => message.type === "START_RUN"
    ? new Promise((resolve) => { releaseStart = () => resolve({ ok: true, status: { running: true, context: { runId: "run-1" } } }); })
    : answer(message);
  internals.state.mode = "series";
  internals.state.seriesId = "series-a";
  internals.state.seriesUrl = "https://www.scribblehub.com/series/series-a/story/";
  internals.state.startUrl = "https://www.scribblehub.com/read/story-a/chapter/1/";

  const starting = internals.launchBackgroundRun();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  internals.applyRemoteRunStatus({ running: false, context: { runId: "run-1", state: { seriesId: "series-a" } } });
  releaseStart();
  await starting;

  assert.equal(internals.state.running, false);
  assert.equal(byId("startRunBtn").disabled, false);
});

test("re-pack maps split positions from a start typed as a chapter number", async () => {
  const seriesUrl = "https://www.scribblehub.com/series/411747/story/";
  const cachedChapters = Array.from({ length: 20 }, (_, index) => ({
    seriesId: "411747",
    chapterId: String(index + 1),
    title: `Chapter ${index + 1}: Story`,
    url: `https://www.scribblehub.com/read/story/chapter/${index + 1}/`,
    rawContentHtml: `<p>Chapter ${index + 1}</p>`,
  }));
  let chunkOptions;
  const { byId, internals } = await loadSidePanel(seriesPageOptions(seriesUrl, {
    cache: {
      async getChaptersForSeries() { return cachedChapters; },
      async countChaptersForSeries() { return cachedChapters.length; },
    },
    chunkChaptersIntoVolumes: (_chapters, options) => {
      chunkOptions = options;
      return [];
    },
  }));
  byId("chunkSizeInput").value = "10";
  byId("volumeBreaksInput").value = "6, 15";
  byId("startNumberInput").value = "1";
  internals.state.tocEntries = cachedChapters.map((chapter, index) => ({ ...chapter, index: index + 1 }));
  internals.state.startUrl = null;
  internals.state.startBySeriesIndex = true;

  await internals.handleRepackCached();

  assert.deepEqual(Array.from(chunkOptions?.manualBreaks ?? []), [6, 15]);
});

test("toggling a skip checkbox keeps keyboard focus on that chapter", async () => {
  const { byId, document, internals } = await loadSidePanel();
  internals.state.tocEntries = [1, 2, 3].map((index) => ({
    index, title: `Chapter ${index}`, url: `https://www.scribblehub.com/read/story/chapter/${index}/`,
  }));
  const checkboxFor = (url) => byId("skipChapterList").children
    .flatMap((row) => row.children || [])
    .find((child) => child.dataset?.chapterUrl === url);

  internals.renderSkippedChapterList();
  const target = "https://www.scribblehub.com/read/story/chapter/2/";
  document.activeElement = checkboxFor(target);
  internals.renderSkippedChapterList();

  assert.equal(checkboxFor(target).focused, true);
  assert.notEqual(checkboxFor(target), document.activeElement);
});

test("the initial status reply is dropped when a newer broadcast arrived first", async () => {
  const { port, internals } = await loadSidePanel();
  const initial = port.messages.find((message) => message.type === "RUNNER_GET_STATUS");

  port.send({ type: "RUNNER_STATUS", status: { running: false, countText: "newer" } });
  port.send({ type: "RUNNER_STATUS_RESULT", requestId: initial.requestId, running: true, context: { runId: "old", state: { seriesId: "s" } } });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(internals.state.running, false);
});

test("a failed initial status request does not reset a run a broadcast already reported", async () => {
  const { port, internals } = await loadSidePanel();

  port.send({ type: "RUNNER_STATUS", status: { running: true, context: { runId: "r", state: { seriesId: "s" } } } });
  assert.equal(internals.state.running, true);
  port.onDisconnect.emit();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(internals.state.running, true);
});

test("the boot read of saved skips does not overwrite a selection that changed while it was pending", async () => {
  const key = "skippedChapterUrlsBySeries:s";
  let releaseRead;
  let slow = false;
  const { chrome, internals } = await loadSidePanel({
    storageGet: async (keys) => {
      if (keys !== null || !slow) return keys === null ? {} : { ...keys };
      await new Promise((resolve) => { releaseRead = resolve; });
      return { [key]: ["/stale"] };
    },
  });

  slow = true;
  const loading = internals.loadSavedSkipSelections();
  await new Promise((resolve) => setImmediate(resolve));
  chrome.storage.onChanged.emit({ [key]: { newValue: ["/fresh"] } }, "local");
  releaseRead();
  await loading;

  internals.state.seriesId = "s";
  internals.resetSkippedChapterSelectionForStoryChange("other");
  assert.deepEqual(Array.from(internals.state.skippedChapterUrls), ["/fresh"]);
});

test("an older echo of this panel's own skip write does not replace a newer local selection", async () => {
  const key = "skippedChapterUrlsBySeries:s";
  const { chrome, internals } = await loadSidePanel();
  internals.state.seriesId = "s";

  internals.state.skippedChapterUrls = new Set(["/a"]);
  await internals.saveSkippedChapterUrls();
  internals.state.skippedChapterUrls = new Set(["/a", "/b"]);
  await internals.saveSkippedChapterUrls();

  // Notifications for both writes arrive afterwards, oldest first.
  chrome.storage.onChanged.emit({ [key]: { newValue: ["/a"] } }, "local");
  assert.deepEqual(Array.from(internals.state.skippedChapterUrls), ["/a", "/b"]);
  chrome.storage.onChanged.emit({ [key]: { newValue: ["/a", "/b"] } }, "local");
  assert.deepEqual(Array.from(internals.state.skippedChapterUrls), ["/a", "/b"]);

  // A change from another panel is still accepted.
  chrome.storage.onChanged.emit({ [key]: { newValue: ["/a", "/b", "/x"] } }, "local");
  assert.deepEqual(Array.from(internals.state.skippedChapterUrls), ["/a", "/b", "/x"]);
});

test("settings edited while a run is starting are kept when the run's own status arrives", async () => {
  let releaseSave;
  const { port, byId, internals } = await loadSidePanel({
    storageSet: () => new Promise((resolve) => { releaseSave = resolve; }),
  });
  internals.state.mode = "series";
  internals.state.seriesId = "series-a";
  internals.state.seriesUrl = "https://www.scribblehub.com/series/series-a/story/";
  internals.state.startUrl = "https://www.scribblehub.com/read/story-a/chapter/1/";
  byId("chunkSizeInput").value = "40";
  const starting = internals.launchBackgroundRun();
  await new Promise((resolve) => setImmediate(resolve));

  byId("chunkSizeInput").value = "25";
  releaseSave();
  await starting;

  const start = port.messages.find((message) => message.type === "START_RUN");
  assert.equal(start.config.chunkSize, 40);
  assert.equal(byId("chunkSizeInput").value, "25");

  // A panel that did not start the run still restores its settings.
  const other = await loadSidePanel();
  other.byId("chunkSizeInput").value = "25";
  other.port.send({ type: "RUNNER_STATUS", status: { running: true, context: {
    runId: "run-9", chunkSize: 40, state: { seriesId: "series-a", mode: "series", title: "A", tocEntries: [] },
  } } });
  assert.equal(other.byId("chunkSizeInput").value, 40);
});

test("re-packing takes the shared operation lock around its cover fetch and refuses to run beside another operation", async () => {
  const chapter = {
    seriesId: "series-a", chapterId: "1", title: "Chapter 1", url: "/chapter/1", rawContentHtml: "<p>A</p>",
  };
  let lockHeldDuringCover = null;
  let cacheReads = 0;
  const panel = await loadSidePanel({
    cache: { getChaptersForSeries: async () => { cacheReads += 1; return [chapter]; } },
    fetcher: { fetchBinary: async () => { lockHeldDuringCover = panel.locks.held.has("scribble-epub-operation"); return new Uint8Array([1]); } },
    chunkChaptersIntoVolumes: () => [],
  });
  panel.internals.state.seriesId = "series-a";
  panel.internals.state.coverUrl = "https://cdn.example/cover.jpg";
  panel.byId("optIncludeCover").checked = true;

  await panel.internals.handleRepackCached();
  assert.equal(lockHeldDuringCover, true);
  assert.equal(panel.locks.held.size, 0);
  assert.equal(panel.byId("startRunBtn").disabled, false);

  // Another operation (for example, a download in the runner) holds the lock.
  lockHeldDuringCover = null;
  cacheReads = 0;
  panel.locks.held.add("scribble-epub-operation");
  await panel.internals.handleRepackCached();
  assert.equal(cacheReads, 0);
  assert.equal(lockHeldDuringCover, null);
  assert.match(panel.byId("statusBanner").textContent, /in progress/);
});

test("settings live in tabs: one panel shows at a time, and only Options before a story is loaded", async () => {
  const { byId, internals } = await loadSidePanel();
  const panels = ["tabPlan", "tabSplits", "tabSkips", "tabOptions"];
  const visible = () => panels.filter((id) => !byId(id).hidden);

  // With no story only Options shows, without the tab strip, so the updater stays reachable.
  internals.renderStoryState();
  assert.deepEqual(visible(), ["tabOptions"]);
  assert.equal(byId("panelTabs").hidden, true);

  internals.state.seriesId = "series-a";
  internals.renderStoryState();
  assert.deepEqual(visible(), ["tabPlan"]);
  assert.equal(byId("panelTabs").hidden, false);
  assert.equal(byId("actionCard").hidden, false);

  byId("tabBtnSkips").listeners.get("click")[0]();
  assert.deepEqual(visible(), ["tabSkips"]);
  assert.equal(byId("tabBtnSkips").getAttribute("aria-selected"), "true");
  assert.equal(byId("tabBtnPlan").getAttribute("aria-selected"), "false");

  // The chosen tab survives a re-render, and arrow keys move between tabs.
  internals.renderStoryState();
  assert.deepEqual(visible(), ["tabSkips"]);
  let prevented = false;
  byId("tabBtnSkips").listeners.get("keydown")[0]({ key: "ArrowRight", preventDefault: () => { prevented = true; } });
  assert.deepEqual(visible(), ["tabOptions"]);
  assert.equal(byId("tabBtnOptions").focused, true);
  assert.equal(prevented, true);
  byId("tabBtnPlan").listeners.get("keydown")[0]({ key: "ArrowLeft", preventDefault() {} });
  assert.deepEqual(visible(), ["tabOptions"], "wraps from Plan to the last tab");
  byId("tabBtnOptions").listeners.get("keydown")[0]({ key: "a", preventDefault() { assert.fail("other keys are left alone"); } });
});

test("the docked run bar summarises the plan, with split and skip counts on the tabs", async () => {
  const { byId, internals } = await loadSidePanel();
  internals.state.seriesId = "series-a";
  byId("startNumberInput").value = "1";
  byId("totalToGrabInput").value = "250";
  byId("chunkSizeInput").value = "100";
  internals.updateVolumePreviewHint();
  assert.equal(byId("startRunBtn").textContent, "Download EPUBs", "no exact count without the chapter list");
  assert.match(byId("dockSummaryText").textContent, /^250 chapters → about 3 EPUBs · ~/);
  assert.equal(byId("tabSplitsBadge").hidden, true);
  assert.equal(byId("tabSkipsBadge").hidden, true);

  byId("volumeBreaksInput").value = "50, 120";
  internals.state.skippedChapterUrls = new Set(["/chapter/7"]);
  internals.renderSkippedChapterList();
  assert.equal(byId("tabSplitsBadge").textContent, 2);
  assert.equal(byId("tabSkipsBadge").textContent, 1);
  assert.equal(byId("tabSplitsBadge").hidden, false);
  assert.match(byId("dockSummaryText").textContent, /· 2 splits edited · 1 skipped$/);

  // Edited splits change the estimate: a split at the last chapter leaves one EPUB, not three.
  byId("volumeBreaksInput").value = "250";
  internals.renderSkippedChapterList();
  assert.match(byId("dockSummaryText").textContent, /^250 chapters → about 1 EPUB · /);
  assert.match(byId("volumePreviewHint").textContent, /^About 1 EPUB /);

  internals.state.grabAllRemaining = true;
  internals.updateVolumePreviewHint();
  assert.equal(byId("startRunBtn").textContent, "Download EPUBs", "all-remaining with an unknown total has no count");
  assert.equal(byId("volumePreviewHint").textContent, "All remaining chapters from Ch. 1 onwards, split at about 100 chapters per EPUB");
});

test("the theme toggle overrides the system theme and the choice is saved and restored", async () => {
  const { document, savedPrefs, internals } = await loadSidePanel();
  const [light, system, dark] = document.querySelectorAll("[data-theme-choice]");
  assert.equal(document.documentElement.dataset.theme, undefined, "follows the system by default");
  assert.equal(system.getAttribute("aria-pressed"), "true");

  await dark.listeners.get("click")[0]();
  assert.equal(document.documentElement.dataset.theme, "dark");
  assert.equal(savedPrefs.theme, "dark");
  assert.equal(dark.getAttribute("aria-pressed"), "true");
  assert.equal(system.getAttribute("aria-pressed"), "false");

  await light.listeners.get("click")[0]();
  assert.equal(document.documentElement.dataset.theme, "light");
  assert.equal(savedPrefs.theme, "light");

  await system.listeners.get("click")[0]();
  assert.equal(document.documentElement.dataset.theme, undefined);
  assert.equal(savedPrefs.theme, "system");

  const restored = await loadSidePanel({ storageGet: async (defaults) => ({ ...defaults, theme: "light" }) });
  assert.equal(restored.document.documentElement.dataset.theme, "light");
  const junk = await loadSidePanel({ storageGet: async (defaults) => ({ ...defaults, theme: "neon" }) });
  assert.equal(junk.document.documentElement.dataset.theme, undefined, "unknown saved values fall back to system");
});

test("the EPUB count is exact once the chapter list is loaded, and follows splits and skips", async () => {
  const { byId, internals } = await loadSidePanel({ chunkChaptersIntoVolumes: realChunkChaptersIntoVolumes });
  const state = internals.state;
  state.seriesId = "series-a";
  state.tocEntries = Array.from({ length: 30 }, (_, index) => ({
    index: index + 1, title: `Chapter ${index + 1}: Story`, url: `/chapter/${index + 1}`,
  }));
  state.totalChapters = 30;
  byId("totalToGrabInput").value = "30";
  byId("chunkSizeInput").value = "10";
  internals.setStartPoint({ url: "/chapter/1", label: "#1", startNumber: 1 });
  assert.equal(byId("startRunBtn").textContent, "Download 3 EPUBs");
  assert.match(byId("volumePreviewHint").textContent, /^3 EPUBs \(Ch\. 1–30\) · 30 chapters at a target of 10 per EPUB · about .* to fetch if nothing is cached$/);
  assert.match(byId("dockSummaryText").textContent, /^30 chapters → 3 EPUBs · /);

  byId("volumeBreaksInput").value = "30";
  byId("volumeBreaksInput").listeners.get("input")[0]();
  assert.equal(byId("startRunBtn").textContent, "Download 1 EPUB");
  assert.match(byId("volumePreviewHint").textContent, /^1 EPUB \(Ch\. 1–30\) · split where you set · /);

  // A volume whose chapters are all skipped produces no EPUB.
  byId("volumeBreaksInput").value = "";
  state.skippedChapterUrls = new Set(Array.from({ length: 10 }, (_, index) => `/chapter/${index + 1}`));
  internals.renderSkippedChapterList();
  assert.equal(byId("startRunBtn").textContent, "Download 2 EPUBs");

  // Skipping everything is still exact: the run makes no EPUB.
  state.skippedChapterUrls = new Set(state.tocEntries.map((entry) => entry.url));
  internals.renderSkippedChapterList();
  assert.equal(byId("startRunBtn").textContent, "Download 0 EPUBs");
  assert.match(byId("volumePreviewHint").textContent, /· every selected chapter is skipped · /);
  assert.match(byId("dockSummaryText").textContent, /→ 0 EPUBs · /);

  // A loaded list shorter than the series can be continued past by the run, so the count is an estimate.
  state.skippedChapterUrls = new Set();
  state.totalChapters = 60;
  byId("totalToGrabInput").value = "60";
  internals.updateVolumePreviewHint();
  assert.equal(byId("startRunBtn").textContent, "Download EPUBs");
  assert.match(byId("dockSummaryText").textContent, /^60 chapters → about 6 EPUBs · /);
});

test("the exact count follows what the run selects: fewer chapters than asked, and a start past the list", async () => {
  const { byId, internals } = await loadSidePanel({ chunkChaptersIntoVolumes: realChunkChaptersIntoVolumes });
  const state = internals.state;
  state.seriesId = "series-a";
  state.totalChapters = 30;
  state.tocEntries = Array.from({ length: 30 }, (_, index) => ({
    index: index + 1, title: `Chapter ${index + 1}: Story`, url: `/chapter/${index + 1}`,
  }));
  byId("chunkSizeInput").value = "100";
  byId("totalToGrabInput").value = "100";
  internals.setStartPoint({ url: "/chapter/1", label: "#1", startNumber: 1 });
  // The default 100-chapter grab of a 30-chapter story only selects 30.
  assert.match(byId("dockSummaryText").textContent, /^30 chapters → 1 EPUB · /);
  assert.match(byId("volumePreviewHint").textContent, /^1 EPUB \(Ch\. 1–30\) · fits in one EPUB \(target 100 chapters each\) · /);

  // Chapter 35 is past the list: the run clamps it, so the panel must not claim zero EPUBs.
  state.mode = "series";
  byId("startNumberInput").value = "35";
  await byId("startNumberInput").listeners.get("change")[0]();
  assert.notEqual(byId("startRunBtn").textContent, "Download 0 EPUBs");
  assert.equal(byId("startRunBtn").textContent, "Download EPUBs");
  assert.match(byId("dockSummaryText").textContent, /about/);
});

test("Options is the visible panel in the page markup, so the updater works before any story renders", () => {
  const html = fs.readFileSync(new URL("../../extension/sidepanel.html", import.meta.url), "utf8");
  const hiddenInMarkup = (id) => new RegExp(`<[^>]*id="${id}"[^>]*\\shidden[\\s>]`).test(html);
  assert.equal(hiddenInMarkup("tabOptions"), false);
  for (const id of ["tabPlan", "tabSplits", "tabSkips", "panelTabs"]) assert.equal(hiddenInMarkup(id), true, id);
});

test("the plan hint treats the per-EPUB size as a target, not a cap", async () => {
  const { byId, internals } = await loadSidePanel({ chunkChaptersIntoVolumes: realChunkChaptersIntoVolumes });
  const state = internals.state;
  state.seriesId = "series-a";
  state.totalChapters = 105;
  state.tocEntries = Array.from({ length: 105 }, (_, index) => ({
    index: index + 1, title: `Chapter ${index + 1}: Story`, url: `/chapter/${index + 1}`,
  }));
  byId("totalToGrabInput").value = "105";
  byId("chunkSizeInput").value = "100";
  internals.setStartPoint({ url: "/chapter/1", label: "#1", startNumber: 1 });
  // A title-aware cut can land past the target, so the wording follows the count and never says "limit".
  const hint = byId("volumePreviewHint").textContent;
  assert.match(hint, /^2 EPUBs \(Ch\. 1–105\) · 105 chapters at a target of 100 per EPUB · /);
  assert.doesNotMatch(hint, /limit/);

  byId("totalToGrabInput").value = "60";
  internals.updateVolumePreviewHint();
  assert.match(byId("volumePreviewHint").textContent, /^1 EPUB \(Ch\. 1–60\) · fits in one EPUB \(target 100 chapters each\) · /);

  // An edited split past the chapters actually selected is ignored by the run, so it is not "where you set".
  state.totalChapters = 30;
  state.tocEntries = state.tocEntries.slice(0, 30);
  byId("totalToGrabInput").value = "100";
  byId("volumeBreaksInput").value = "50";
  internals.updateVolumePreviewHint();
  assert.match(byId("volumePreviewHint").textContent, /^1 EPUB \(Ch\. 1–30\) · fits in one EPUB \(target 100 chapters each\) · /);

  // Skips that reduce the output to one EPUB, or none, change the explanation too.
  byId("volumeBreaksInput").value = "";
  byId("totalToGrabInput").value = "30";
  byId("chunkSizeInput").value = "10";
  state.skippedChapterUrls = new Set(Array.from({ length: 20 }, (_, index) => `/chapter/${index + 1}`));
  internals.renderSkippedChapterList();
  assert.match(byId("volumePreviewHint").textContent, /^1 EPUB \(Ch\. 1–30\) · fits in one EPUB \(target 10 chapters each\) · /);
  state.skippedChapterUrls = new Set(state.tocEntries.map((entry) => entry.url));
  internals.renderSkippedChapterList();
  assert.match(byId("volumePreviewHint").textContent, /^0 EPUBs \(Ch\. 1–30\) · every selected chapter is skipped · /);

  // An edited split must not hide that nothing will be produced.
  byId("volumeBreaksInput").value = "10";
  internals.renderSkippedChapterList();
  assert.match(byId("volumePreviewHint").textContent, /^0 EPUBs \(Ch\. 1–30\) · every selected chapter is skipped · /);
});
