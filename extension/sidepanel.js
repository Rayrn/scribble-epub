import { ChapterCache } from "./lib/cache.js";
import { parseSafeHtml } from "./lib/safe-html.js";
import { buildEpubBytes, chunkChaptersIntoVolumes, sanitizeFilename } from "./lib/epub.js";
import {
  checkLatestRelease,
  downloadAndInstallLatestUpdate,
} from "./lib/updater.js";
import {
  ChallengeBlockedError,
  DEFAULT_DELAY_MS,
  ScribbleFetcher,
  classifyScribbleUrl,
  extractChapterNumberFromTitle,
  normalizeTocOldestFirst,
  parseChapterDocument,
  parseSeriesDocument,
} from "./lib/scribblehub.js";

const IS_BACKGROUND_RUNNER = new URLSearchParams(location.search).get("backgroundRunner") === "1";
let contextPort = null;
let contextPortReady = false;
const queuedContextMessages = [];
const pendingDownloads = new Map();
let downloadRequestId = 0;
let runnerStatus = null;
let runnerClosing = false;
let hasBackgroundRun = false;

function connectContextPort() {
  contextPort = chrome.runtime.connect({
    name: IS_BACKGROUND_RUNNER ? "background-runner" : "sidepanel-ui",
  });
  contextPortReady = true;
  contextPort.onMessage.addListener((message) => {
    if (message?.type === "DOWNLOAD_RESULT") {
      const pending = pendingDownloads.get(message.requestId);
      if (!pending) return;
      pendingDownloads.delete(message.requestId);
      clearTimeout(pending.timeoutId);
      if (message.error) pending.reject(new Error(message.error));
      else pending.resolve(message.downloadId);
      return;
    }
    if (IS_BACKGROUND_RUNNER) {
      if (message?.type === "GET_RUNNER_STATUS") {
        if (hasBackgroundRun) publishRunnerStatus();
      } else if (message?.type === "START_RUN") {
        applyBackgroundRunConfig(message.config);
        runFetchAndBundle();
      } else if (message?.type === "STOP_RUN") {
        state.abortController?.abort();
      } else if (message?.type === "CLEAR_VOLUMES") {
        clearGeneratedVolumes();
      } else if (message?.type === "CLOSE_RUNNER") {
        runnerClosing = true;
      }
    } else {
      if (message?.type === "RUNNER_STATUS") applyRemoteRunStatus(message.status);
      if (message?.type === "CONTROL_ERROR") showBanner(message.message, "error");
    }
  });
  if (IS_BACKGROUND_RUNNER) {
    contextPort.onDisconnect.addListener(() => {
      contextPortReady = false;
      if (!runnerClosing) setTimeout(connectContextPort, 250);
    });
  }
  while (contextPortReady && queuedContextMessages.length > 0) {
    contextPort.postMessage(queuedContextMessages.shift());
  }
}

function postContextMessage(message, { queueWhenDisconnected = false } = {}) {
  if (!contextPortReady || !contextPort) {
    if (queueWhenDisconnected) queuedContextMessages.push(message);
    return false;
  }
  try {
    contextPort.postMessage(message);
    return true;
  } catch {
    contextPortReady = false;
    if (queueWhenDisconnected) queuedContextMessages.push(message);
    return false;
  }
}

if (IS_BACKGROUND_RUNNER) document.body.hidden = true;
connectContextPort();
if (IS_BACKGROUND_RUNNER) {
  window.addEventListener("pagehide", () => {
    runnerClosing = true;
  });
}

let liveEtaTracker = null;

function formatEtaDuration(ms) {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return `${hours}h ${String(mins).padStart(2, "0")}m`;
  }
  if (mins >= 10 || secs === 0) {
    return `${mins}m`;
  }
  return `${mins}m ${String(secs).padStart(2, "0")}s`;
}

function renderLiveEta(currentWaitRemainingMs = null) {
  const el = document.getElementById("etaText");
  if (!el || !liveEtaTracker || !liveEtaTracker.knownTotal) {
    if (el) el.hidden = true;
    return;
  }

  const {
    doneCount,
    knownTotal,
    flushedCount,
    chunkSize,
    avgStepMs,
    inFlightWaitTotalMs,
  } = liveEtaTracker;

  const remainingChapters = Math.max(0, knownTotal - doneCount);
  if (remainingChapters === 0) {
    el.hidden = true;
    return;
  }

  // Account for portion of the current chapter's polite wait already elapsed
  let elapsedCurrentStepMs = 0;
  if (currentWaitRemainingMs != null && inFlightWaitTotalMs > 0) {
    elapsedCurrentStepMs = Math.max(0, inFlightWaitTotalMs - currentWaitRemainingMs);
  }

  const totalRemainingMs = Math.max(
    0,
    remainingChapters * avgStepMs - elapsedCurrentStepMs
  );

  const nextVolumeTarget = Math.min(knownTotal, flushedCount + chunkSize);
  const chaptersToNextVolume = Math.max(0, nextVolumeTarget - doneCount);
  const nextVolumeMs = Math.max(
    0,
    chaptersToNextVolume * avgStepMs - elapsedCurrentStepMs
  );

  const finishTime = new Date(Date.now() + totalRemainingMs).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });

  el.hidden = false;
  el.title = `Estimated finish around ${finishTime}`;
  if (nextVolumeTarget < knownTotal && chaptersToNextVolume > 0) {
    el.textContent = `· ETA ~${formatEtaDuration(totalRemainingMs)} (Next EPUB ~${formatEtaDuration(nextVolumeMs)})`;
  } else {
    el.textContent = `· ETA ~${formatEtaDuration(totalRemainingMs)}`;
  }
  publishRunnerStatus();
}

const cache = new ChapterCache();
const fetcher = new ScribbleFetcher({
  delayMs: DEFAULT_DELAY_MS,
  onWaitTick: (ms) => {
    const el = document.getElementById("waitCountdownText");
    if (!el) return;
    if (ms > 0) {
      el.hidden = false;
      el.querySelector(".wait-time").textContent = `${(ms / 1000).toFixed(1)}s`;
      if (liveEtaTracker && ms > liveEtaTracker.inFlightWaitTotalMs) {
        liveEtaTracker.inFlightWaitTotalMs = ms;
      }
      renderLiveEta(ms);
      publishRunnerStatus();
    } else {
      el.hidden = true;
      publishRunnerStatus();
    }
  },
});

let cacheChapterRecords = [];
const selectedCacheChapterIds = new Set();

const state = {
  activeTabId: null,
  activeTabUrl: null,
  activeTabHtml: null,
  mode: null, // "series" | "chapter"
  seriesId: "",
  seriesUrl: "",
  title: "",
  author: "",
  coverUrl: null,
  description: "",
  genres: [],
  totalChapters: null,
  firstChapterUrl: null,
  continueChapterUrl: null,
  continueChapterLabel: null,
  newestCachedChapter: null,
  tocEntries: [], // Sorted Oldest -> Newest when loaded
  startBySeriesIndex: false,
  startUrl: null,
  startLabel: "",
  grabAllRemaining: false,
  running: false,
  abortController: null,
  generatedBlobs: [], // [{ filename, url }]
};

function publishRunnerStatus(overrides = {}) {
  if (!IS_BACKGROUND_RUNNER) return;
  const status = {
    running: state.running,
    countText: $("progressCountText")?.textContent || "",
    detail: $("progressDetailText")?.textContent || "",
    progressPercent: parseFloat($("progressBarFill")?.style.width) || 0,
    eta: $("etaText")?.textContent || "",
    wait: document.querySelector("#waitCountdownText .wait-time")?.textContent || "",
    waitVisible: Boolean($("waitCountdownText") && !$("waitCountdownText").hidden),
    banner: $("statusBanner")?.textContent || "",
    bannerKind: $("statusBanner")?.className?.replace("status-banner", "").trim() || "info",
    volumes: state.generatedBlobs.map(({ filename, blobUrl }) => ({ filename, url: blobUrl })),
    ...overrides,
  };
  postContextMessage({ type: "RUNNER_STATUS", status });
}

function applyRemoteRunStatus(status) {
  if (!status) return;
  runnerStatus = status;
  state.running = Boolean(status.running);
  $("startRunBtn").disabled = state.running;
  $("stopRunBtn").hidden = !state.running;
  $("progressPanel").hidden = !state.running && !status.detail;
  if (status.countText) $("progressCountText").textContent = status.countText;
  if (status.detail) $("progressDetailText").textContent = status.detail;
  if (Number.isFinite(status.progressPercent)) {
    $("progressBarFill").style.width = `${status.progressPercent}%`;
  }
  $("etaText").textContent = status.eta || "";
  $("etaText").hidden = !status.eta;
  $("waitCountdownText").hidden = !status.waitVisible;
  document.querySelector("#waitCountdownText .wait-time").textContent = status.wait || "";
  if (status.banner) showBanner(status.banner, status.bannerKind || "info");
  else if (status.running) {
    showBanner("Download is running in the background. You can close this panel and reopen it from the toolbar.", "info");
  } else showBanner("");
  state.generatedBlobs = (status.volumes || []).map((volume) => ({
    filename: volume.filename,
    blobUrl: volume.url,
    background: true,
  }));
  renderVolumesList();
}

function applyBackgroundRunConfig(config) {
  hasBackgroundRun = true;
  Object.assign(state, config.state, {
    activeTabId: null,
    activeTabHtml: null,
    activeTabRawUrl: null,
    running: false,
    abortController: null,
  });
  $("titleInput").value = config.title;
  $("authorInput").value = config.author;
  $("startNumberInput").value = config.startNumber;
  $("totalToGrabInput").value = config.totalToGrab;
  $("chunkSizeInput").value = config.chunkSize;
  $("delaySecondsInput").value = config.delaySeconds;
  $("optRemoveAuthorNotes").checked = config.options.removeAuthorNotes;
  $("optCleanDividers").checked = config.options.cleanDividers;
  $("optFlattenTables").checked = config.options.flattenTables;
  $("optIncludeCover").checked = config.options.includeCover;
  $("progressPanel").hidden = false;
  $("progressCountText").textContent = "0 / Preparing…";
  $("progressDetailText").textContent = "Preparing background download…";
  $("progressBarFill").style.width = "0%";
  $("etaText").hidden = true;
  $("waitCountdownText").hidden = true;
  showBanner("");
  fetcher.setDelayMs(config.delaySeconds * 1000);
}

const $ = (id) => document.getElementById(id);

const PREF_DEFAULTS = {
  chunkSize: 100,
  totalToGrab: 100,
  delaySeconds: 7.5,
  removeAuthorNotes: true,
  cleanDividers: true,
  flattenTables: true,
  includeCover: true,
};

async function loadPrefs() {
  try {
    const saved = await chrome.storage.local.get(PREF_DEFAULTS);
    $("chunkSizeInput").value = saved.chunkSize;
    $("totalToGrabInput").value = saved.totalToGrab;
    $("delaySecondsInput").value = saved.delaySeconds;
    $("optRemoveAuthorNotes").checked = saved.removeAuthorNotes;
    $("optCleanDividers").checked = saved.cleanDividers;
    $("optFlattenTables").checked = saved.flattenTables;
    $("optIncludeCover").checked = saved.includeCover;
    fetcher.setDelayMs(Number(saved.delaySeconds) * 1000);
  } catch {
    // Use HTML defaults
  }
}

async function savePrefs() {
  const prefs = {
    chunkSize: Math.max(1, parseInt($("chunkSizeInput").value, 10) || 100),
    totalToGrab: Math.max(1, parseInt($("totalToGrabInput").value, 10) || 100),
    delaySeconds: Math.max(2, parseFloat($("delaySecondsInput").value) || 7.5),
    removeAuthorNotes: $("optRemoveAuthorNotes").checked,
    cleanDividers: $("optCleanDividers").checked,
    flattenTables: $("optFlattenTables").checked,
    includeCover: $("optIncludeCover").checked,
  };
  fetcher.setDelayMs(prefs.delaySeconds * 1000);
  try {
    await chrome.storage.local.set(prefs);
  } catch {
    // Non-fatal
  }
}

function getCleanerOptions() {
  return {
    removeAuthorNotes: $("optRemoveAuthorNotes").checked,
    cleanDividersForTts: $("optCleanDividers").checked,
    flattenTablesForTts: $("optFlattenTables").checked,
    dedupeTitleHeading: true,
    unwrapSpoilers: true,
  };
}

function showBanner(message, kind = "info") {
  const el = $("statusBanner");
  if (!message) {
    el.hidden = true;
    el.textContent = "";
    el.className = "status-banner";
    return;
  }
  el.hidden = false;
  el.textContent = message;
  el.className = `status-banner ${kind}`;
  publishRunnerStatus();
}

function updateVolumePreviewHint() {
  const startNum = Math.max(1, parseInt($("startNumberInput").value, 10) || 1);
  const chunkSize = Math.max(1, parseInt($("chunkSizeInput").value, 10) || 100);
  const grabCount = state.grabAllRemaining
    ? state.totalChapters
      ? Math.max(1, state.totalChapters - startNum + 1)
      : null
    : Math.max(1, parseInt($("totalToGrabInput").value, 10) || 100);

  if (grabCount == null) {
    $("volumePreviewHint").textContent = `Will fetch all remaining chapters from Ch. ${startNum} onwards in ${chunkSize}-chapter EPUBs`;
    return;
  }

  const volCount = Math.ceil(grabCount / chunkSize);
  const endNum = startNum + grabCount - 1;
  const delaySec = Math.max(2, parseFloat($("delaySecondsInput").value) || 7.5);
  const estMs = Math.max(0, grabCount - 1) * (delaySec * 1000 + 650) + 800;
  $("volumePreviewHint").textContent = `Will output ${volCount} EPUB${volCount === 1 ? "" : "s"} (Ch. ${startNum}–${endNum}, up to ${chunkSize} per book) · ~${formatEtaDuration(estMs)} uncached`;
}

async function refreshCacheBadges() {
  if (!state.seriesId) {
    $("cachedCountBadge").hidden = true;
    $("cacheCard").hidden = true;
    cacheChapterRecords = [];
    selectedCacheChapterIds.clear();
    return;
  }
  const count = await cache.countChaptersForSeries(state.seriesId);
  $("cacheCard").hidden = false;
  $("repackCachedBtn").disabled = count === 0 || state.running;
  $("clearCacheBtn").disabled = count === 0 || state.running;
  $("exportCacheBtn").disabled = count === 0 || state.running;
  $("importCacheBtn").disabled = state.running;
  if (count > 0) {
    $("cachedCountBadge").hidden = false;
    $("cachedCountBadge").textContent = `${count} cached`;
    $("cacheSummaryLabel").textContent = `${count} chapter${count === 1 ? "" : "s"} stored`;
  } else {
    $("cachedCountBadge").hidden = true;
    $("cacheSummaryLabel").textContent = "No chapters stored";
  }
  if ($("cacheManagerDetails").open && !state.running) {
    await refreshCacheChapterList();
  }
}

function getVisibleCacheChapters() {
  const needle = $("cacheChapterFilterInput").value.trim().toLowerCase();
  return cacheChapterRecords.filter((chapter) => {
    const title = String(chapter.title || "");
    return !needle || title.toLowerCase().includes(needle) || String(chapter.chapterId).includes(needle);
  });
}

function renderCacheChapterList() {
  const list = $("cacheChapterList");
  list.replaceChildren();
  const visible = getVisibleCacheChapters();
  if (visible.length === 0) {
    const empty = document.createElement("div");
    empty.className = "cache-empty-state";
    empty.textContent = cacheChapterRecords.length === 0
      ? "No cached chapters for this series yet."
      : "No chapters match this filter.";
    list.appendChild(empty);
  }

  for (const chapter of visible) {
    const chapterId = String(chapter.chapterId);
    const label = document.createElement("label");
    label.className = "cache-chapter-row";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = selectedCacheChapterIds.has(chapterId);
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) selectedCacheChapterIds.add(chapterId);
      else selectedCacheChapterIds.delete(chapterId);
      updateCacheSelectionControls();
    });
    const title = document.createElement("span");
    const number = extractChapterNumberFromTitle(chapter.title);
    title.textContent = `${number ? `Ch. ${number} · ` : ""}${chapter.title || `Chapter ${chapterId}`}`;
    label.append(checkbox, title);
    list.appendChild(label);
  }

  const allVisibleSelected = visible.length > 0 && visible.every((chapter) =>
    selectedCacheChapterIds.has(String(chapter.chapterId))
  );
  $("selectVisibleCacheBtn").textContent = allVisibleSelected ? "Deselect visible" : "Select visible";
  updateCacheSelectionControls();
}

function updateCacheSelectionControls() {
  const selectionCount = selectedCacheChapterIds.size;
  $("cacheSelectionSummary").textContent = `${selectionCount} selected`;
  $("clearSelectedCacheBtn").disabled = selectionCount === 0 || state.running;
  $("selectVisibleCacheBtn").disabled = getVisibleCacheChapters().length === 0 || state.running;
}

async function refreshCacheChapterList() {
  if (!state.seriesId) {
    cacheChapterRecords = [];
    selectedCacheChapterIds.clear();
    renderCacheChapterList();
    return;
  }
  cacheChapterRecords = await cache.getChaptersForSeries(state.seriesId);
  cacheChapterRecords.sort((a, b) => {
    const aNumber = extractChapterNumberFromTitle(a.title);
    const bNumber = extractChapterNumberFromTitle(b.title);
    if (aNumber != null && bNumber != null && aNumber !== bNumber) return aNumber - bNumber;
    return (Number(a.chapterId) || 0) - (Number(b.chapterId) || 0);
  });
  const cachedIds = new Set(cacheChapterRecords.map((chapter) => String(chapter.chapterId)));
  for (const id of selectedCacheChapterIds) {
    if (!cachedIds.has(id)) selectedCacheChapterIds.delete(id);
  }
  renderCacheChapterList();
}

function compareCachedChapterOrder(a, b) {
  const aNumber = extractChapterNumberFromTitle(a.title);
  const bNumber = extractChapterNumberFromTitle(b.title);
  if (aNumber != null && bNumber != null && aNumber !== bNumber) return aNumber - bNumber;

  const aId = Number(a.chapterId);
  const bId = Number(b.chapterId);
  if (Number.isFinite(aId) && Number.isFinite(bId) && aId !== bId) return aId - bId;

  return (Number(a.fetchedAt) || 0) - (Number(b.fetchedAt) || 0);
}

function getCachedChapterStartNumber(chapter) {
  const titleNumber = extractChapterNumberFromTitle(chapter?.title);
  if (titleNumber != null) return titleNumber;
  return state.tocEntries.find((entry) => entry.url === chapter?.url)?.index ?? null;
}

function updateCachedStartButton() {
  const chapter = state.newestCachedChapter;
  const number = getCachedChapterStartNumber(chapter);
  $("useCachedChBtn").hidden = state.mode !== "series" || !chapter;
  $("useCachedChBtn").textContent = number != null ? `Newest cached · Ch. ${number}` : "Newest cached";
}

function setActiveStartMode(mode) {
  $("useFirstChBtn").classList.toggle("active", mode === "first");
  $("useContinueChBtn").classList.toggle("active", mode === "continue");
  $("useCachedChBtn").classList.toggle("active", mode === "cached");
}

async function refreshNewestCachedChapter(seriesId = state.seriesId) {
  if (!seriesId) {
    state.newestCachedChapter = null;
    updateCachedStartButton();
    return null;
  }
  const chapters = await cache.getChaptersForSeries(seriesId);
  chapters.sort(compareCachedChapterOrder);
  state.newestCachedChapter = chapters.at(-1) || null;
  updateCachedStartButton();
  return state.newestCachedChapter;
}

function buildCacheArchiveSeriesRecord(series) {
  const seriesId = String(series.seriesId);
  const classified = classifyScribbleUrl(series.seriesUrl || "");
  return {
    seriesId,
    seriesUrl: classified.kind === "series" && classified.seriesId === seriesId
      ? classified.canonicalUrl
      : `https://www.scribblehub.com/series/${seriesId}/`,
    title: String(series.title || "Untitled Series"),
    author: String(series.author || "Unknown Author"),
    coverUrl: String(series.coverUrl || ""),
    description: String(series.description || ""),
    genres: Array.isArray(series.genres) ? series.genres.map(String) : [],
    totalChapters: Number(series.totalChapters) || null,
  };
}

async function handleExportSeriesCache() {
  if (!state.seriesId || state.running) return;
  const chapters = await cache.getChaptersForSeries(state.seriesId);
  if (chapters.length === 0) {
    showBanner("There are no cached chapters for this series to export.", "info");
    return;
  }
  const series = await cache.getSeries(state.seriesId) || {
    seriesId: state.seriesId,
    seriesUrl: state.seriesUrl,
    title: state.title,
    author: state.author,
    coverUrl: state.coverUrl,
    description: state.description,
    genres: state.genres,
    totalChapters: state.totalChapters,
  };
  const archive = {
    format: "scribble-hub-to-epub-cache",
    version: 1,
    exportedAt: new Date().toISOString(),
    series: buildCacheArchiveSeriesRecord(series),
    chapters,
  };
  const filename = `${sanitizeFilename(series.title || `scribblehub-${state.seriesId}`)}-cache.json`;
  const objectUrl = URL.createObjectURL(new Blob([JSON.stringify(archive, null, 2)], {
    type: "application/json",
  }));
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
  showBanner(`Exported ${chapters.length} cached chapter(s) for ${series.title || "this series"}.`, "success");
}

function validateCacheArchive(archive) {
  if (archive?.format !== "scribble-hub-to-epub-cache" || archive.version !== 1) {
    throw new Error("This is not a supported Scribble Hub to EPUB cache export.");
  }
  const seriesId = String(archive.series?.seriesId || "");
  if (!/^\d+$/.test(seriesId) || !Array.isArray(archive.chapters) || archive.chapters.length === 0) {
    throw new Error("The cache export is missing its series or chapter data.");
  }
  if (seriesId !== String(state.seriesId)) {
    throw new Error("Open the matching Scribble Hub series before importing this cache file.");
  }

  const series = buildCacheArchiveSeriesRecord(archive.series);
  const seenChapterIds = new Set();
  const chapters = archive.chapters.map((chapter) => {
    const chapterId = String(chapter?.chapterId || "");
    const classified = classifyScribbleUrl(String(chapter?.url || ""));
    if (
      String(chapter?.seriesId || "") !== seriesId ||
      !/^\d+$/.test(chapterId) ||
      seenChapterIds.has(chapterId) ||
      classified.kind !== "chapter" ||
      classified.seriesId !== seriesId ||
      classified.chapterId !== chapterId ||
      typeof chapter.rawContentHtml !== "string"
    ) {
      throw new Error("The cache export contains a malformed or mismatched chapter record.");
    }
    seenChapterIds.add(chapterId);
    const optionalChapterUrl = (url) => {
      const info = classifyScribbleUrl(String(url || ""));
      return info.kind === "chapter" && info.seriesId === seriesId ? info.canonicalUrl : null;
    };
    return {
      seriesId,
      chapterId,
      url: classified.canonicalUrl,
      title: String(chapter.title || `Chapter ${chapterId}`),
      seriesTitle: String(chapter.seriesTitle || series.title),
      seriesUrl: series.seriesUrl,
      author: String(chapter.author || series.author),
      rawContentHtml: chapter.rawContentHtml,
      wordCount: Number(chapter.wordCount) || 0,
      nextUrl: optionalChapterUrl(chapter.nextUrl),
      prevUrl: optionalChapterUrl(chapter.prevUrl),
      fetchedAt: Number(chapter.fetchedAt) || Date.now(),
    };
  });
  return { series, chapters };
}

async function handleImportSeriesCache(event) {
  const file = event.target.files?.[0];
  event.target.value = "";
  if (!file || !state.seriesId || state.running) return;
  try {
    const archive = JSON.parse(await file.text());
    if (state.running) throw new Error("Wait for the current download to finish before importing cache data.");
    const { series, chapters } = validateCacheArchive(archive);
    const existingIds = new Set(
      (await cache.getChaptersForSeries(state.seriesId)).map((chapter) => String(chapter.chapterId))
    );
    const replacements = chapters.filter((chapter) => existingIds.has(chapter.chapterId)).length;
    const detail = replacements > 0
      ? ` ${replacements} matching cached chapter(s) will be replaced.`
      : "";
    if (!confirm(`Import ${chapters.length} chapter(s) for "${series.title}"?${detail}`)) return;
    await cache.importSeriesArchive(series, chapters);
    await hydrateFromCachedSeries(state.seriesId);
    await refreshNewestCachedChapter();
    await refreshCacheBadges();
    await refreshCacheChapterList();
    showBanner(`Imported ${chapters.length} cached chapter(s) for ${series.title}.`, "success");
  } catch (err) {
    showBanner(`Cache import failed: ${err.message}`, "error");
  }
}

async function handleClearSelectedCache() {
  if (!state.seriesId || state.running) return;
  const chapterIds = [...selectedCacheChapterIds];
  if (chapterIds.length === 0) return;
  if (!confirm(`Clear ${chapterIds.length} selected cached chapter(s) for "${state.title || "this series"}"?`)) {
    return;
  }
  const removed = await cache.clearChaptersForSeries(state.seriesId, chapterIds);
  selectedCacheChapterIds.clear();
  await refreshNewestCachedChapter();
  await refreshCacheBadges();
  await refreshCacheChapterList();
  showBanner(`Cleared ${removed} selected cached chapter(s).`, "info");
}

function setStartPoint({ url, label, startNumber = null }) {
  state.startUrl = url;
  state.startLabel = label || url || "—";
  $("startChapterLabel").textContent = state.startLabel;
  if (startNumber != null && Number.isFinite(startNumber) && startNumber >= 1) {
    $("startNumberInput").value = Math.floor(startNumber);
  } else {
    const inferred = extractChapterNumberFromTitle(label);
    if (inferred != null && inferred >= 1) {
      $("startNumberInput").value = Math.floor(inferred);
    }
  }
  updateVolumePreviewHint();
}

function renderStoryState() {
  const hasStory = Boolean(state.seriesId || state.startUrl || state.startBySeriesIndex);
  $("emptyStateCard").hidden = hasStory;
  $("storyCard").hidden = !hasStory;
  $("rangeCard").hidden = !hasStory;
  $("optionsCard").hidden = !hasStory;
  $("actionCard").hidden = !hasStory;
  if (!hasStory) return;

  $("pageModeBadge").textContent = state.mode === "chapter" ? "Chapter Tab" : "Series Page";
  if (state.totalChapters) {
    $("totalChaptersBadge").hidden = false;
    $("totalChaptersBadge").textContent = `${state.totalChapters} ch`;
  } else {
    $("totalChaptersBadge").hidden = true;
  }

  $("storyTitleText").textContent = state.title || "Untitled Series";
  $("storyAuthorText").textContent = state.author || "Unknown Author";
  $("titleInput").value = state.title || "";
  $("authorInput").value = state.author || "";

  if (state.coverUrl) {
    $("coverPreview").src = state.coverUrl;
    $("coverPreview").hidden = false;
    $("coverFallback").hidden = true;
  } else {
    $("coverPreview").hidden = true;
    $("coverFallback").hidden = false;
  }

  $("seriesStartBox").hidden = state.mode !== "series";
  if (state.mode === "series") {
    $("useFirstChBtn").disabled = false;
    if (state.continueChapterUrl) {
      $("useContinueChBtn").hidden = false;
      $("useContinueChBtn").textContent = state.continueChapterLabel || "Continue Reading";
    } else {
      $("useContinueChBtn").hidden = true;
    }
  }
  updateCachedStartButton();

  updateVolumePreviewHint();
  refreshCacheBadges();
}

function renderTocDropdown(filterText = "") {
  const select = $("tocStartSelect");
  select.innerHTML = "";
  const needle = filterText.trim().toLowerCase();

  const filtered = state.tocEntries.filter((entry) => {
    if (!needle) return true;
    return (
      entry.title.toLowerCase().includes(needle) ||
      String(entry.index).includes(needle)
    );
  });

  for (const entry of filtered) {
    const opt = document.createElement("option");
    opt.value = String(entry.index - 1);
    opt.textContent = `#${entry.index} — ${entry.title}`;
    if (entry.url === state.startUrl) {
      opt.selected = true;
    }
    select.appendChild(opt);
  }

  if (filtered.length > 0 && !filtered.some((e) => e.url === state.startUrl)) {
    const firstMatch = filtered[0];
    select.value = String(firstMatch.index - 1);
    setActiveStartMode(null);
    state.startBySeriesIndex = false;
    setStartPoint({
      url: firstMatch.url,
      label: `#${firstMatch.index} — ${firstMatch.title}`,
      startNumber: firstMatch.index,
    });
  }
}

async function hydrateFromCachedSeries(seriesId) {
  const cachedSeries = await cache.getSeries(seriesId);
  if (!cachedSeries) return;
  if (!state.title && cachedSeries.title) state.title = cachedSeries.title;
  if ((!state.author || state.author === "Unknown Author") && cachedSeries.author) {
    state.author = cachedSeries.author;
  }
  if (!state.coverUrl && cachedSeries.coverUrl) state.coverUrl = cachedSeries.coverUrl;
  if (!state.description && cachedSeries.description) state.description = cachedSeries.description;
  if ((!state.genres || state.genres.length === 0) && cachedSeries.genres) {
    state.genres = cachedSeries.genres;
  }
  if (!state.totalChapters && cachedSeries.totalChapters) {
    state.totalChapters = cachedSeries.totalChapters;
  }
  if (state.tocEntries.length === 0 && cachedSeries.tocEntries?.length > 0) {
    state.tocEntries = cachedSeries.tocEntries;
  }
}

async function applyParsedDocument(doc, url, rawHtml = null, tabId = null) {
  const previousSeriesId = state.seriesId;
  const info = classifyScribbleUrl(url);
  if (info.kind === "other") {
    showBanner("Open a Scribble Hub series or chapter page first.", "error");
    return;
  }

  showBanner("");
  state.activeTabId = tabId;
  state.activeTabRawUrl = url;
  state.activeTabUrl = info.canonicalUrl;
  state.activeTabHtml = rawHtml;
  state.tocEntries = [];
  $("tocPickerWrap").hidden = true;

  if (info.kind === "series") {
    const parsed = parseSeriesDocument(doc, info.canonicalUrl);
    state.mode = "series";
    state.seriesId = parsed.seriesId;
    state.seriesUrl = parsed.seriesUrl;
    state.title = parsed.title;
    state.author = parsed.author;
    state.coverUrl = parsed.coverUrl;
    state.description = parsed.description;
    state.genres = parsed.genres;
    state.totalChapters = parsed.totalChapters;
    state.firstChapterUrl = parsed.firstChapterUrl;
    state.continueChapterUrl = parsed.continueChapterUrl;
    state.continueChapterLabel = parsed.continueChapterLabel;

    await hydrateFromCachedSeries(state.seriesId);
    await cache.saveSeries({
      seriesId: state.seriesId,
      seriesUrl: state.seriesUrl,
      title: state.title,
      author: state.author,
      coverUrl: state.coverUrl,
      description: state.description,
      genres: state.genres,
      totalChapters: state.totalChapters,
    });
    const newestCachedChapter = await refreshNewestCachedChapter(state.seriesId);

    if (state.tocEntries.length > 0) {
      $("tocPickerWrap").hidden = false;
      renderTocDropdown();
    }

    if (newestCachedChapter) {
      setActiveStartMode("cached");
      state.startBySeriesIndex = false;
      setStartPoint({
        url: newestCachedChapter.url,
        label: newestCachedChapter.title || `Chapter ${newestCachedChapter.chapterId}`,
        startNumber: getCachedChapterStartNumber(newestCachedChapter),
      });
    } else {
      setActiveStartMode("first");
      state.startBySeriesIndex = true;
      if (state.firstChapterUrl) {
        setStartPoint({
          url: state.firstChapterUrl,
          label: "Chapter 1 (First Chapter)",
          startNumber: 1,
        });
      } else {
        setStartPoint({
          url: null,
          label: "Chapter #1 (resolved from TOC on start)",
          startNumber: 1,
        });
      }
    }
  } else if (info.kind === "chapter") {
    const parsedCh = parseChapterDocument(doc, info.canonicalUrl);
    state.mode = "chapter";
    state.startBySeriesIndex = false;
    state.seriesId = parsedCh.seriesId;
    state.seriesUrl = parsedCh.seriesUrl || info.inferredSeriesUrl || "";
    state.title = parsedCh.seriesTitle || "";
    state.author = parsedCh.author || "Unknown Author";
    state.coverUrl = null;
    state.description = "";
    state.genres = [];
    state.totalChapters = null;

    // Immediately cache the already-open chapter for free (zero network cost)!
    if (parsedCh.rawContentHtml) {
      await cache.saveChapter(parsedCh);
    }

    await refreshNewestCachedChapter(state.seriesId);

    await hydrateFromCachedSeries(state.seriesId);

    const chNum = extractChapterNumberFromTitle(parsedCh.title) || 1;
    setStartPoint({
      url: parsedCh.url,
      label: parsedCh.title,
      startNumber: chNum,
    });
  }

  if (previousSeriesId !== state.seriesId) {
    selectedCacheChapterIds.clear();
    $("cacheChapterFilterInput").value = "";
  }
  renderStoryState();
}

async function detectActiveTab({ silentIfNonScribble = false } = {}) {
  if (state.running) return;
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab?.id || !tab.url) {
      if (!silentIfNonScribble) {
        showBanner("No active browser tab found.", "error");
      }
      return;
    }

    const info = classifyScribbleUrl(tab.url);
    if (info.kind === "other") {
      if (!silentIfNonScribble) {
        $("emptyStateCard").hidden = false;
        showBanner("Active tab isn't on scribblehub.com — open a story or paste a URL.", "error");
      }
      return;
    }

    const [inj] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => ({
        href: window.location.href,
        html: document.documentElement.outerHTML,
      }),
    });

    if (!inj?.result?.html) {
      throw new Error("Could not read active tab HTML.");
    }

    const doc = parseSafeHtml(inj.result.html);
    await applyParsedDocument(doc, inj.result.href, inj.result.html, tab.id);
  } catch (err) {
    if (!silentIfNonScribble) {
      showBanner(`Could not inspect tab: ${err.message}`, "error");
    }
  }
}

async function triggerBrowserDownload(epubBytes, filename) {
  const blob = new Blob([epubBytes], { type: "application/epub+zip" });
  const blobUrl = URL.createObjectURL(blob);
  const safeName = sanitizeFilename(filename.replace(/\.epub$/i, "")) + ".epub";

  state.generatedBlobs.push({ filename: safeName, blobUrl });
  renderVolumesList();
  publishRunnerStatus();
  await requestBackgroundDownload(blobUrl, safeName, false);
}

function requestBackgroundDownload(url, filename, saveAs) {
  const requestId = ++downloadRequestId;
  return new Promise((resolve, reject) => {
    const timeoutId = setTimeout(() => {
      pendingDownloads.delete(requestId);
      reject(new Error("The browser download request timed out."));
    }, 120000);
    pendingDownloads.set(requestId, { resolve, reject, timeoutId });
    const sent = postContextMessage(
      { type: "DOWNLOAD", requestId, url, filename, saveAs },
      { queueWhenDisconnected: IS_BACKGROUND_RUNNER }
    );
    if (!sent && !IS_BACKGROUND_RUNNER) {
      clearTimeout(timeoutId);
      pendingDownloads.delete(requestId);
      reject(new Error("The background download service is unavailable."));
    }
  });
}

function renderVolumesList() {
  const wrap = $("volumesListWrap");
  const list = $("volumesList");
  if (state.generatedBlobs.length === 0) {
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;
  list.innerHTML = "";
  for (const item of state.generatedBlobs) {
    const li = document.createElement("li");
    li.className = "volume-row";

    const span = document.createElement("span");
    span.className = "volume-name";
    span.textContent = item.filename;

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn btn-secondary btn-sm";
    btn.textContent = "Save again";
    btn.addEventListener("click", () => {
      requestBackgroundDownload(item.blobUrl, item.filename, true)
        .catch((err) => showBanner(`Could not save EPUB again: ${err.message}`, "error"));
    });

    li.append(span, btn);
    list.appendChild(li);
  }
}

function clearGeneratedVolumes() {
  for (const item of state.generatedBlobs) {
    URL.revokeObjectURL(item.blobUrl);
  }
  state.generatedBlobs.length = 0;
  renderVolumesList();
  if (!IS_BACKGROUND_RUNNER) postContextMessage({ type: "CLEAR_VOLUMES" });
  publishRunnerStatus();
}

async function maybeFetchSeriesMetadata(signal) {
  if (
    state.seriesUrl &&
    (!state.title || state.author === "Unknown Author" || ($("optIncludeCover").checked && !state.coverUrl))
  ) {
    try {
      const seriesDoc = await fetcher.fetchDocument(state.seriesUrl, {
        referer: state.startUrl || "https://www.scribblehub.com/",
        signal,
      });
      const meta = parseSeriesDocument(seriesDoc, state.seriesUrl);
      if (!state.title && meta.title) state.title = meta.title;
      if ((!state.author || state.author === "Unknown Author") && meta.author) {
        state.author = meta.author;
      }
      if (!state.coverUrl && meta.coverUrl) state.coverUrl = meta.coverUrl;
      if (!state.description && meta.description) state.description = meta.description;
      if (state.genres.length === 0 && meta.genres.length > 0) state.genres = meta.genres;
      if (!state.totalChapters && meta.totalChapters) state.totalChapters = meta.totalChapters;

      await cache.saveSeries({
        seriesId: state.seriesId,
        seriesUrl: state.seriesUrl,
        title: state.title,
        author: state.author,
        coverUrl: state.coverUrl,
        description: state.description,
        genres: state.genres,
        totalChapters: state.totalChapters,
      });
      renderStoryState();
    } catch {
      // Non-fatal; chapter fetch can still proceed with user/inferred title.
    }
  }
}

async function maybeFetchCoverBytes(signal) {
  if (!$("optIncludeCover").checked || !state.coverUrl) return null;
  try {
    return await fetcher.fetchBinary(state.coverUrl, {
      referer: state.seriesUrl || "https://www.scribblehub.com/",
      signal,
    });
  } catch {
    return null;
  }
}

async function emitVolume(volumeDescriptor, coverAsset) {
  const epubBytes = await buildEpubBytes({
    title: volumeDescriptor.bookTitle,
    seriesTitle: $("titleInput").value.trim() || state.title || "Untitled Series",
    volumeIndex: volumeDescriptor.volumeIndex,
    author: $("authorInput").value.trim() || state.author || "Unknown Author",
    description: state.description,
    genres: state.genres,
    language: "en",
    cover: coverAsset,
    chapters: volumeDescriptor.chapters,
    cleanerOptions: getCleanerOptions(),
  });
  await triggerBrowserDownload(epubBytes, volumeDescriptor.filename);
}

function buildBackgroundRunConfig() {
  return {
    state: {
      mode: state.mode,
      seriesId: state.seriesId,
      seriesUrl: state.seriesUrl,
      title: state.title,
      author: state.author,
      coverUrl: state.coverUrl,
      description: state.description,
      genres: state.genres,
      totalChapters: state.totalChapters,
      firstChapterUrl: state.firstChapterUrl,
      continueChapterUrl: state.continueChapterUrl,
      continueChapterLabel: state.continueChapterLabel,
      tocEntries: state.tocEntries,
      startBySeriesIndex: state.startBySeriesIndex,
      startUrl: state.startUrl,
      startLabel: state.startLabel,
      grabAllRemaining: state.grabAllRemaining,
    },
    title: $("titleInput").value.trim() || state.title || "Untitled Series",
    author: $("authorInput").value.trim() || state.author || "Unknown Author",
    startNumber: Math.max(1, parseInt($("startNumberInput").value, 10) || 1),
    totalToGrab: Math.max(1, parseInt($("totalToGrabInput").value, 10) || 100),
    chunkSize: Math.max(1, parseInt($("chunkSizeInput").value, 10) || 100),
    delaySeconds: Math.max(2, parseFloat($("delaySecondsInput").value) || 7.5),
    options: {
      removeAuthorNotes: $("optRemoveAuthorNotes").checked,
      cleanDividers: $("optCleanDividers").checked,
      flattenTables: $("optFlattenTables").checked,
      includeCover: $("optIncludeCover").checked,
    },
  };
}

async function launchBackgroundRun() {
  if (state.running) return;
  if (!state.startUrl && !(state.mode === "series" && state.seriesUrl)) {
    showBanner("Choose a starting chapter first (or click Load Full Chapter List).", "error");
    return;
  }
  if (!IS_BACKGROUND_RUNNER) await savePrefs();
  $("startRunBtn").disabled = true;
  showBanner("Starting background download…", "info");
  postContextMessage({ type: "START_RUN", config: buildBackgroundRunConfig() });
}

async function runFetchAndBundle() {
  if (state.running) return;
  if (!state.startUrl && !(state.mode === "series" && state.seriesUrl)) {
    showBanner("Choose a starting chapter first (or click Load Full Chapter List).", "error");
    return;
  }

  if (!IS_BACKGROUND_RUNNER) await savePrefs();
  state.title = $("titleInput").value.trim() || state.title || "Untitled Series";
  state.author = $("authorInput").value.trim() || state.author || "Unknown Author";

  const chunkSize = Math.max(1, parseInt($("chunkSizeInput").value, 10) || 100);
  const startNumber = Math.max(1, parseInt($("startNumberInput").value, 10) || 1);
  const maxChapters = state.grabAllRemaining
    ? 5000
    : Math.max(1, parseInt($("totalToGrabInput").value, 10) || 100);

  const ac = new AbortController();
  state.running = true;
  state.abortController = ac;
  $("startRunBtn").disabled = true;
  $("stopRunBtn").hidden = false;
  $("progressPanel").hidden = false;
  showBanner("");

  const collected = [];
  let collectedCount = 0;
  let flushedCount = 0;
  let coverAsset = null;

  const setProgress = (done, totalLabel, detail) => {
    $("progressCountText").textContent = `${done} / ${totalLabel}`;
    const denom = typeof totalLabel === "number" && totalLabel > 0 ? totalLabel : Math.max(done, 1);
    const pct = Math.min(100, Math.round((done / denom) * 100));
    $("progressBarFill").style.width = `${pct}%`;
    $("progressDetailText").textContent = detail;
    publishRunnerStatus();
  };

  try {
    setProgress(0, state.grabAllRemaining ? "All" : maxChapters, "Checking series metadata…");
    await maybeFetchSeriesMetadata(ac.signal);
    coverAsset = await maybeFetchCoverBytes(ac.signal);

    // When on a Series page in index mode (e.g. Ch 1 or user-typed Start Ch. #), resolve exact starting chapter URL in 1 request
    let effectiveStartUrl = state.startUrl;
    if (
      state.mode === "series" &&
      state.startBySeriesIndex
    ) {
      const hasCompleteToc =
        state.totalChapters && state.tocEntries.length >= state.totalChapters;
      if (hasCompleteToc && state.tocEntries.length >= startNumber) {
        const picked = state.tocEntries[startNumber - 1];
        effectiveStartUrl = picked.url;
        setStartPoint({
          url: picked.url,
          label: `#${picked.index} — ${picked.title}`,
          startNumber,
        });
      } else {
        setProgress(
          0,
          state.grabAllRemaining ? "All" : maxChapters,
          `Locating Chapter #${startNumber} in Series TOC…`
        );
        const rawTabTocParam = (() => {
          try {
            return new URL(state.activeTabRawUrl || "").searchParams.get("toc");
          } catch {
            return null;
          }
        })();
        const isPageOneTab =
          state.activeTabUrl === state.seriesUrl &&
          state.activeTabHtml &&
          (!rawTabTocParam || rawTabTocParam === "1");
        const initialDoc = isPageOneTab
          ? parseSafeHtml(state.activeTabHtml)
          : null;
        const resolved = await fetcher.resolveSeriesChapterByIndex({
          seriesUrl: state.seriesUrl,
          totalChapters: state.totalChapters,
          targetIndex: startNumber,
          initialDoc,
          signal: ac.signal,
        });
        effectiveStartUrl = resolved.url;
        setStartPoint({
          url: resolved.url,
          label: `#${startNumber} — ${resolved.title}`,
          startNumber,
        });
      }
    }

    if (!effectiveStartUrl) {
      throw new Error("Could not resolve starting chapter URL.");
    }

    // Determine whether we can slice directly from loaded TOC or walk sequentially via Next links.
    const tocStartIdx = state.tocEntries.findIndex((e) => e.url === effectiveStartUrl);
    const plannedTocSlice =
      tocStartIdx >= 0
        ? state.tocEntries.slice(tocStartIdx, tocStartIdx + maxChapters)
        : null;

    const targetTotalLabel = plannedTocSlice
      ? plannedTocSlice.length
      : state.grabAllRemaining
      ? state.totalChapters
        ? Math.max(1, state.totalChapters - startNumber + 1)
        : "All"
      : maxChapters;

    const cachedNextUrlByPreviousUrl = !plannedTocSlice && state.seriesId
      ? await cache.getNextUrlMapForSeries(state.seriesId)
      : new Map();

    const baselineStepMs = fetcher.delayMs + 650;
    let networkFetchedCount = 0;
    let networkTotalElapsedMs = 0;

    liveEtaTracker = {
      doneCount: 0,
      knownTotal: typeof targetTotalLabel === "number" ? targetTotalLabel : null,
      flushedCount: 0,
      chunkSize,
      avgStepMs: baselineStepMs,
      inFlightWaitTotalMs: 0,
    };
    renderLiveEta();

    let currentUrl = effectiveStartUrl;
    let refererUrl = state.seriesUrl || "https://www.scribblehub.com/";

    for (let step = 0; step < maxChapters && currentUrl; step++) {
      if (ac.signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }

      const targetUrl = plannedTocSlice ? plannedTocSlice[step]?.url : currentUrl;
      if (!targetUrl) break;

      let chapterRecord = await cache.getChapterByUrl(targetUrl);
      if (!chapterRecord) {
        const targetInfo = classifyScribbleUrl(targetUrl);
        if (targetInfo.kind === "chapter") {
          chapterRecord = await cache.getChapterById(
            targetInfo.seriesId,
            targetInfo.chapterId
          );
        }
      }
      const cachedNextUrl = cachedNextUrlByPreviousUrl.get(targetUrl) || null;
      const needsNextUrlRefresh =
        !plannedTocSlice &&
        chapterRecord &&
        !chapterRecord.nextUrl &&
        !cachedNextUrl &&
        step + 1 < maxChapters;

      let fromCache = false;
      if (chapterRecord?.rawContentHtml && !needsNextUrlRefresh) {
        fromCache = true;
      } else {
        liveEtaTracker.inFlightWaitTotalMs = 0;
        const fetchStartedAt = Date.now();
        setProgress(
          collectedCount,
          targetTotalLabel,
          `Fetching chapter ${startNumber + step}…`
        );
        const doc = await fetcher.fetchDocument(targetUrl, {
          referer: refererUrl,
          signal: ac.signal,
        });
        const stepDurationMs = Date.now() - fetchStartedAt;
        // First network request skips polite delay, so measure steady-state step pace from subsequent fetches
        if (networkFetchedCount > 0 || stepDurationMs >= fetcher.delayMs * 0.7) {
          networkTotalElapsedMs += stepDurationMs;
          networkFetchedCount += 1;
          liveEtaTracker.avgStepMs = Math.round(
            0.3 * baselineStepMs + 0.7 * (networkTotalElapsedMs / networkFetchedCount)
          );
        } else {
          networkFetchedCount += 1;
        }
        const parsed = parseChapterDocument(doc, targetUrl);
        if (!parsed.seriesId && state.seriesId) parsed.seriesId = state.seriesId;
        if (!state.seriesId && parsed.seriesId) state.seriesId = parsed.seriesId;
        if (!state.title && parsed.seriesTitle) {
          state.title = parsed.seriesTitle;
          $("titleInput").value = state.title;
          $("storyTitleText").textContent = state.title;
        }
        chapterRecord = await cache.saveChapter(parsed);
      }

      refererUrl = targetUrl;
      collected.push(chapterRecord);
      collectedCount += 1;
      liveEtaTracker.doneCount = collectedCount;
      liveEtaTracker.inFlightWaitTotalMs = 0;
      renderLiveEta();

      setProgress(
        collectedCount,
        targetTotalLabel,
        `${fromCache ? "⚡ Cached" : "🌐 Fetched"}: ${chapterRecord.title}`
      );
      await refreshCacheBadges();

      // Emit completed N-chapter volume immediately so the user can import Vol 1 right away!
      const unflushed = collected.length;
      if (unflushed >= chunkSize) {
        const [vol] = chunkChaptersIntoVolumes(
          collected.slice(0, chunkSize),
          {
            chunkSize,
            startNumber: startNumber + flushedCount,
            seriesTitle: $("titleInput").value.trim() || state.title || "Series",
          }
        );
        vol.volumeIndex = Math.floor(flushedCount / chunkSize) + 1;
        setProgress(collectedCount, targetTotalLabel, `Packing ${vol.filename}…`);
        await emitVolume(vol, coverAsset);
        collected.splice(0, chunkSize);
        flushedCount += chunkSize;
        if (liveEtaTracker) {
          liveEtaTracker.flushedCount = flushedCount;
          renderLiveEta();
        }
      }

      if (plannedTocSlice) {
        currentUrl = plannedTocSlice[step + 1]?.url || null;
      } else {
        currentUrl = chapterRecord.nextUrl || cachedNextUrl || null;
      }
    }

    // Flush any remaining chapters (< chunkSize) into the final volume
    if (collected.length > 0) {
      const [vol] = chunkChaptersIntoVolumes(collected, {
        chunkSize,
        startNumber: startNumber + flushedCount,
        seriesTitle: $("titleInput").value.trim() || state.title || "Series",
      });
      vol.volumeIndex = Math.floor(flushedCount / chunkSize) + 1;
      setProgress(collectedCount, collectedCount, `Packing ${vol.filename}…`);
      await emitVolume(vol, coverAsset);
      flushedCount += collected.length;
      collected.length = 0;
    }

    setProgress(collectedCount, collectedCount, `Finished ${collectedCount} chapter(s).`);
    showBanner(
      `Done! Packed ${collectedCount} chapter(s) oldest-to-newest into EPUB.`,
      "success"
    );
  } catch (err) {
    // Only auto-export partial volumes on unexpected network/security pauses, not manual Stop clicks
    if (err?.name !== "AbortError" && collected.length > 0) {
      try {
        const [partialVol] = chunkChaptersIntoVolumes(collected, {
          chunkSize,
          startNumber: startNumber + flushedCount,
          seriesTitle: $("titleInput").value.trim() || state.title || "Series",
        });
        partialVol.volumeIndex = Math.floor(flushedCount / chunkSize) + 1;
        await emitVolume(partialVol, coverAsset);
        flushedCount += collected.length;
        collected.length = 0;
      } catch {
        // Ignore partial pack failure
      }
    }

    if (err?.name === "AbortError") {
      showBanner(
        `Stopped cleanly. ${collectedCount} chapter(s) cached locally.`,
        "info"
      );
    } else if (err instanceof ChallengeBlockedError) {
      showBanner(err.message, "error");
    } else {
      showBanner(`Error: ${err?.message || err}`, "error");
    }
  } finally {
    liveEtaTracker = null;
    $("etaText").hidden = true;
    await fetcher.clearNavigationHeaders();
    $("waitCountdownText").hidden = true;
    state.running = false;
    state.abortController = null;
    $("startRunBtn").disabled = false;
    $("stopRunBtn").hidden = true;
    await refreshCacheBadges();
    publishRunnerStatus();
  }
}

async function handleLoadFullToc() {
  if (state.running || !state.seriesUrl) return;
  const ac = new AbortController();
  state.running = true;
  state.abortController = ac;
  $("loadFullTocBtn").disabled = true;
  $("stopRunBtn").hidden = false;
  $("progressPanel").hidden = false;
  showBanner("");

  try {
    const initialDoc =
      state.activeTabUrl === state.seriesUrl && state.activeTabHtml
        ? parseSafeHtml(state.activeTabHtml)
        : null;

    const entries = await fetcher.fetchSeriesTocOldestFirst({
      seriesMeta: state,
      initialDoc,
      tabId: state.activeTabId,
      signal: ac.signal,
      onProgress: ({ phase, loaded, total }) => {
        const label = total || "?";
        $("progressCountText").textContent = `${loaded} / ${label}`;
        const pct = total ? Math.min(100, Math.round((loaded / total) * 100)) : 30;
        $("progressBarFill").style.width = `${pct}%`;
        $("progressDetailText").textContent =
          phase === "ajax"
            ? "Loading full chapter list…"
            : `Loading TOC pages (${loaded} of ${label} chapters)…`;
      },
    });

    state.tocEntries = entries;
    state.totalChapters = entries.length || state.totalChapters;
    await cache.saveSeries({
      seriesId: state.seriesId,
      tocEntries: entries,
      totalChapters: state.totalChapters,
    });

    $("tocPickerWrap").hidden = false;
    renderTocDropdown($("tocFilterInput").value);
    if (entries.length > 0) {
      setStartPoint({
        url: entries[0].url,
        label: `#1 — ${entries[0].title}`,
        startNumber: 1,
      });
    }
    renderStoryState();
    showBanner(`Loaded ${entries.length} chapters sorted Oldest → Newest.`, "success");
  } catch (err) {
    if (err?.name === "AbortError") {
      showBanner("TOC loading stopped.", "info");
    } else {
      showBanner(`TOC load failed: ${err.message}`, "error");
    }
  } finally {
    liveEtaTracker = null;
    $("etaText").hidden = true;
    await fetcher.clearNavigationHeaders();
    $("waitCountdownText").hidden = true;
    state.running = false;
    state.abortController = null;
    $("loadFullTocBtn").disabled = false;
    $("stopRunBtn").hidden = true;
  }
}

async function handleRepackCached() {
  if (!state.seriesId || state.running) return;
  const cachedChapters = await cache.getChaptersForSeries(state.seriesId);
  if (cachedChapters.length === 0) {
    showBanner("No cached chapters found for this series yet.", "error");
    return;
  }

  // Order cached chapters chronologically: prefer TOC order if loaded, else chain prevUrl->nextUrl, else chapterId ascending
  let ordered = [];
  if (state.tocEntries.length > 0) {
    const byUrl = new Map(cachedChapters.map((c) => [c.url, c]));
    ordered = state.tocEntries.map((e) => byUrl.get(e.url)).filter(Boolean);
  }
  if (ordered.length < cachedChapters.length) {
    ordered = [...cachedChapters].sort(
      (a, b) => (Number(a.chapterId) || 0) - (Number(b.chapterId) || 0)
    );
  }

  const chunkSize = Math.max(1, parseInt($("chunkSizeInput").value, 10) || 100);
  const firstNum = extractChapterNumberFromTitle(ordered[0]?.title) || 1;
  const volumes = chunkChaptersIntoVolumes(ordered, {
    chunkSize,
    startNumber: firstNum,
    seriesTitle: $("titleInput").value.trim() || state.title || "Series",
  });

  const coverAsset = await maybeFetchCoverBytes(null);
  for (const vol of volumes) {
    await emitVolume(vol, coverAsset);
  }
  showBanner(
    `Re-packed ${ordered.length} cached chapter(s) into ${volumes.length} EPUB volume(s)!`,
    "success"
  );
}

if (!IS_BACKGROUND_RUNNER) {
// Wire Event Listeners
$("detectTabBtn").addEventListener("click", () => detectActiveTab({ silentIfNonScribble: false }));

$("updateExtBtn").addEventListener("click", async (event) => {
  if (state.running) return;
  const btn = $("updateExtBtn");
  btn.disabled = true;
  try {
    showBanner("Checking Rayrn/scribble-epub for updates…", "info");
    const info = await checkLatestRelease();
    if (!info.latestVersion) {
      showBanner("No published release found on GitHub yet.", "info");
      return;
    }
    if (!info.updateAvailable && !event.shiftKey) {
      btn.classList.remove("btn-update-ready");
      btn.textContent = "Update";
      showBanner(
        `Up to date (v${info.currentVersion}). Shift-click Update to force reinstall.`,
        "success"
      );
      return;
    }
    await downloadAndInstallLatestUpdate({
      forcePickFolder: event.shiftKey,
      onStatus: (msg) => showBanner(msg, "info"),
    });
  } catch (err) {
    if (err?.name !== "AbortError") {
      showBanner(`Update failed: ${err.message}`, "error");
    }
  } finally {
    btn.disabled = false;
  }
});

$("loadManualUrlBtn").addEventListener("click", async () => {
  const url = $("manualUrlInput").value.trim();
  const info = classifyScribbleUrl(url);
  if (info.kind === "other") {
    showBanner("Please enter a valid scribblehub.com series or chapter URL.", "error");
    return;
  }
  try {
    showBanner("Loading page…", "info");
    const doc = await fetcher.fetchDocument(info.canonicalUrl, { skipRateLimit: true });
    await applyParsedDocument(doc, info.canonicalUrl, null, null);
  } catch (err) {
    showBanner(`Failed to load URL: ${err.message}`, "error");
  } finally {
    liveEtaTracker = null;
    $("etaText").hidden = true;
    await fetcher.clearNavigationHeaders();
  }
});

$("useFirstChBtn").addEventListener("click", () => {
  setActiveStartMode("first");
  state.startBySeriesIndex = true;
  const firstUrl = state.firstChapterUrl || state.tocEntries[0]?.url || null;
  setStartPoint({
    url: firstUrl,
    label: firstUrl ? "Chapter 1 (First Chapter)" : "Chapter #1 (resolved from TOC on start)",
    startNumber: 1,
  });
});

$("useContinueChBtn").addEventListener("click", () => {
  if (!state.continueChapterUrl) return;
  setActiveStartMode("continue");
  state.startBySeriesIndex = false;
  setStartPoint({
    url: state.continueChapterUrl,
    label: state.continueChapterLabel || "Continue Reading",
  });
});

$("useCachedChBtn").addEventListener("click", () => {
  const chapter = state.newestCachedChapter;
  if (!chapter) return;
  setActiveStartMode("cached");
  state.startBySeriesIndex = false;
  setStartPoint({
    url: chapter.url,
    label: chapter.title || `Chapter ${chapter.chapterId}`,
    startNumber: getCachedChapterStartNumber(chapter),
  });
});

$("loadFullTocBtn").addEventListener("click", handleLoadFullToc);

$("tocFilterInput").addEventListener("input", (e) => {
  renderTocDropdown(e.target.value);
});

$("tocStartSelect").addEventListener("change", (e) => {
  const idx = parseInt(e.target.value, 10);
  const entry = state.tocEntries[idx];
  if (entry) {
    setActiveStartMode(null);
    state.startBySeriesIndex = false;
    setStartPoint({
      url: entry.url,
      label: `#${entry.index} — ${entry.title}`,
      startNumber: entry.index,
    });
  }
});

$("toggleCustomUrlBtn").addEventListener("click", () => {
  const wrap = $("customStartUrlWrap");
  wrap.hidden = !wrap.hidden;
});

$("applyCustomStartBtn").addEventListener("click", () => {
  const raw = $("customStartUrlInput").value.trim();
  const info = classifyScribbleUrl(raw);
  if (info.kind !== "chapter") {
    showBanner("Paste a Scribble Hub chapter URL (/read/.../chapter/.../).", "error");
    return;
  }
  showBanner("");
  setActiveStartMode(null);
  state.startBySeriesIndex = false;
  setStartPoint({
    url: info.canonicalUrl,
    label: `Custom chapter (${info.chapterId})`,
  });
  $("customStartUrlWrap").hidden = true;
});

for (const chip of document.querySelectorAll("[data-grab]")) {
  chip.addEventListener("click", () => {
    const val = chip.getAttribute("data-grab");
    document.querySelectorAll("[data-grab]").forEach((c) => c.classList.remove("active"));
    chip.classList.add("active");
    if (val === "all") {
      state.grabAllRemaining = true;
      $("totalToGrabInput").disabled = true;
    } else {
      state.grabAllRemaining = false;
      $("totalToGrabInput").disabled = false;
      $("totalToGrabInput").value = val;
    }
    updateVolumePreviewHint();
  });
}

for (const id of [
  "startNumberInput",
  "totalToGrabInput",
  "chunkSizeInput",
  "delaySecondsInput",
  "optRemoveAuthorNotes",
  "optCleanDividers",
  "optFlattenTables",
  "optIncludeCover",
]) {
  $(id).addEventListener("change", () => {
    if (id === "totalToGrabInput") {
      state.grabAllRemaining = false;
      document.querySelectorAll("[data-grab]").forEach((c) => c.classList.remove("active"));
    }
    if (id === "startNumberInput" && state.mode === "series") {
      state.startBySeriesIndex = true;
      setActiveStartMode(null);
      const targetNum = Math.max(1, parseInt($("startNumberInput").value, 10) || 1);
      if (targetNum === 1 && state.firstChapterUrl) {
        $("startChapterLabel").textContent = "Chapter 1 (First Chapter)";
        state.startUrl = state.firstChapterUrl;
      } else if (state.tocEntries.length >= targetNum) {
        const picked = state.tocEntries[targetNum - 1];
        $("startChapterLabel").textContent = `#${picked.index} — ${picked.title}`;
        state.startUrl = picked.url;
      } else {
        $("startChapterLabel").textContent = `Chapter #${targetNum} (resolved from TOC on start)`;
        state.startUrl = null;
      }
    }
    updateVolumePreviewHint();
    savePrefs();
  });
}

$("titleInput").addEventListener("input", () => {
  state.title = $("titleInput").value.trim();
  $("storyTitleText").textContent = state.title || "Untitled Series";
  updateVolumePreviewHint();
});

$("authorInput").addEventListener("input", () => {
  state.author = $("authorInput").value.trim();
  $("storyAuthorText").textContent = state.author || "Unknown Author";
});

$("startRunBtn").addEventListener("click", launchBackgroundRun);

$("stopRunBtn").addEventListener("click", () => {
  postContextMessage({ type: "STOP_RUN" });
});

$("repackCachedBtn").addEventListener("click", handleRepackCached);

$("clearVolumesBtn").addEventListener("click", clearGeneratedVolumes);

$("cacheManagerDetails").addEventListener("toggle", () => {
  if ($("cacheManagerDetails").open) {
    refreshCacheChapterList().catch((err) => showBanner(`Could not load cached chapter list: ${err.message}`, "error"));
  }
});

$("cacheChapterFilterInput").addEventListener("input", renderCacheChapterList);

$("selectVisibleCacheBtn").addEventListener("click", () => {
  const visible = getVisibleCacheChapters();
  const allSelected = visible.length > 0 && visible.every((chapter) =>
    selectedCacheChapterIds.has(String(chapter.chapterId))
  );
  for (const chapter of visible) {
    const chapterId = String(chapter.chapterId);
    if (allSelected) selectedCacheChapterIds.delete(chapterId);
    else selectedCacheChapterIds.add(chapterId);
  }
  renderCacheChapterList();
});

$("exportCacheBtn").addEventListener("click", () => {
  handleExportSeriesCache().catch((err) => showBanner(`Cache export failed: ${err.message}`, "error"));
});

$("importCacheBtn").addEventListener("click", () => $("importCacheFileInput").click());
$("importCacheFileInput").addEventListener("change", handleImportSeriesCache);
$("clearSelectedCacheBtn").addEventListener("click", () => {
  handleClearSelectedCache().catch((err) => showBanner(`Could not clear selected chapters: ${err.message}`, "error"));
});

$("clearCacheBtn").addEventListener("click", async () => {
  if (!state.seriesId || state.running) return;
  if (!confirm(`Clear locally cached chapters for "${state.title || "this series"}"?`)) return;
  await cache.clearSeriesCache(state.seriesId);
  selectedCacheChapterIds.clear();
  await refreshNewestCachedChapter();
  await refreshCacheBadges();
  await refreshCacheChapterList();
  showBanner("Cleared local chapter cache for this series.", "info");
});

// Auto-sync when user switches tabs or navigates on Scribble Hub while idle
chrome.tabs.onActivated.addListener(() => {
  detectActiveTab({ silentIfNonScribble: true });
});

chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (changeInfo.status === "complete" && tab.active && tab.url?.includes("scribblehub.com")) {
    detectActiveTab({ silentIfNonScribble: true });
  }
});

// Boot
$("extVersionLabel").textContent = `v${chrome.runtime.getManifest().version}`;
await loadPrefs();
await detectActiveTab({ silentIfNonScribble: true });

// Silent background check for newer GitHub Release
checkLatestRelease()
  .then((info) => {
    if (info.updateAvailable) {
      const btn = $("updateExtBtn");
      btn.classList.add("btn-update-ready");
      btn.textContent = `Update v${info.latestVersion}`;
      btn.title = `Install v${info.latestVersion} (currently v${info.currentVersion})`;
    }
  })
  .catch(() => {
    // Silent when offline or signed out of GitHub
  });
}
