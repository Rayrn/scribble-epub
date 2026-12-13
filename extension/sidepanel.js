import { ChapterCache } from "./lib/cache.js";
import { parseSafeHtml } from "./lib/safe-html.js";
import {
  buildEpubBytes,
  chunkChaptersIntoVolumes,
  discoverVolumeBoundarySuggestions,
  getVolumeBoundaryWindow,
  sanitizeFilename,
} from "./lib/epub.js";
import {
  checkLatestRelease,
  downloadAndInstallLatestUpdate,
} from "./lib/updater.js";
import { createReconnectingPort } from "./lib/reconnecting-port.js";
import {
  DEFAULT_DELAY_MS,
  ScribbleFetcher,
  classifyScribbleUrl,
  extractChapterNumberFromTitle,
  normalizeTocOldestFirst,
  parseChapterDocument,
  parseSeriesDocument,
} from "./lib/scribblehub.js";
import {
  applyNewestCachedChapterIfCurrent,
  canStartBackgroundRun,
  compareCachedChapterOrder,
  getBackgroundVolumeSignature,
  hydrateCachedSeriesState,
  localOperationOwnsPanel,
  mergeGeneratedVolumes,
  resetRunnerSeriesState,
  restoreContextForNewRunnerRun,
} from "./lib/runner-panel-state.js";

const pendingDownloads = new Map();
const SKIPPED_CHAPTERS_STORAGE_KEY = "skippedChapterUrlsBySeries";
const skippedChapterStorageKey = (seriesId) => `${SKIPPED_CHAPTERS_STORAGE_KEY}:${encodeURIComponent(seriesId)}`;
let skippedChapterSaveQueue = Promise.resolve();
let skippedChapterSelectionRevision = 0;
const pendingSkippedChapterLoads = new Map();
let downloadRequestId = 0;
let runnerStatus = null;
let tabInspectionGeneration = 0;
let backgroundVolumeSignature = null;
let remoteUpdateInProgress = false;
let extensionUpdateLockId = null;
let updateLockRenewalTimer = null;
let remoteUpdateExpiryTimer = null;
let updateLockRequestId = 0;
const pendingUpdateLockRequests = new Map();

function rejectPendingDownloads(reason) {
  for (const [requestId, pending] of pendingDownloads) {
    clearTimeout(pending.timeoutId);
    pendingDownloads.delete(requestId);
    pending.reject(new Error(reason));
  }
}

function rejectPendingUpdateLockRequests(reason) {
  for (const [requestId, pending] of pendingUpdateLockRequests) {
    clearTimeout(pending.timeoutId);
    pendingUpdateLockRequests.delete(requestId);
    pending.reject(new Error(reason));
  }
}

const contextConnection = createReconnectingPort({
  connectPort: () => chrome.runtime.connect({ name: "sidepanel-ui" }),
  onMessage: (message) => {
    if (message?.type === "DOWNLOAD_RESULT") {
      const pending = pendingDownloads.get(message.requestId);
      if (!pending) return;
      pendingDownloads.delete(message.requestId);
      clearTimeout(pending.timeoutId);
      if (message.error) pending.reject(new Error(message.error));
      else pending.resolve(message.downloadId);
      return;
    }
    if (message?.type === "UPDATE_LOCK_RESULT") {
      const pending = pendingUpdateLockRequests.get(message.requestId);
      if (!pending) {
        // A request can complete after its caller timed out or disconnected.
        // Release any lock it acquired so the late response cannot strand the worker.
        if (message.acquired && message.lockId) {
          postContextMessage({ type: "UPDATE_LOCK_END", lockId: message.lockId }, { queueWhenDisconnected: true });
        }
        return;
      }
      pendingUpdateLockRequests.delete(message.requestId);
      clearTimeout(pending.timeoutId);
      if (message.acquired) {
        extensionUpdateLockId = pending.lockId;
        scheduleUpdateLockRenewal();
      }
      pending.resolve(message);
      return;
    }
    if (message?.type === "UPDATE_LOCK_STATUS") {
      remoteUpdateInProgress = Boolean(message.inProgress);
      if (remoteUpdateExpiryTimer !== null) clearTimeout(remoteUpdateExpiryTimer);
      remoteUpdateExpiryTimer = null;
      if (remoteUpdateInProgress && Number.isFinite(message.expiresAt)) {
        remoteUpdateExpiryTimer = setTimeout(() => {
          remoteUpdateInProgress = false;
          remoteUpdateExpiryTimer = null;
          syncUpdateButtonDisabledState();
        }, Math.max(0, message.expiresAt - Date.now()));
        remoteUpdateExpiryTimer?.unref?.();
      }
      syncUpdateButtonDisabledState();
      return;
    }
    if (message?.type === "RUNNER_STATUS") applyRemoteRunStatus(message.status);
    if (message?.type === "CONTROL_ERROR") showBanner(message.message, "error");
  },
  onDisconnect: () => {
    rejectPendingDownloads("The background connection closed. Try saving the EPUB again.");
    rejectPendingUpdateLockRequests("The background connection closed. Try updating again.");
  },
});

function connectContextPort() {
  return contextConnection.connect();
}

function postContextMessage(message, options) {
  return contextConnection.post(message, options);
}

function scheduleUpdateLockRenewal() {
  if (updateLockRenewalTimer !== null) clearTimeout(updateLockRenewalTimer);
  if (!extensionUpdateLockId) return;
  updateLockRenewalTimer = setTimeout(() => {
    updateLockRenewalTimer = null;
    if (!extensionUpdateLockId) return;
    postContextMessage({ type: "UPDATE_LOCK_RENEW", lockId: extensionUpdateLockId }, { queueWhenDisconnected: true });
    scheduleUpdateLockRenewal();
  }, 60_000);
  updateLockRenewalTimer?.unref?.();
}

connectContextPort();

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

const cache = new ChapterCache();
const fetcher = new ScribbleFetcher({
  delayMs: DEFAULT_DELAY_MS,
  onWaitTick: (ms) => {
    const el = document.getElementById("waitCountdownText");
    if (!el) return;
    if (ms > 0) {
      el.hidden = false;
      el.querySelector(".wait-time").textContent = `${(ms / 1000).toFixed(1)}s`;
    } else {
      el.hidden = true;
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
  skippedChapterUrls: new Set(),
  startBySeriesIndex: false,
  startUrl: null,
  startLabel: "",
  grabAllRemaining: false,
  running: false,
  abortController: null,
  generatedBlobs: [], // [{ filename, url }]
};

let updateInProgress = false;
let preserveUpdateLockOnHide = false;

window.addEventListener("pagehide", () => {
  if (!preserveUpdateLockOnHide) releaseExtensionUpdateLock();
});

function syncUpdateButtonDisabledState() {
  const canStart = canStartBackgroundRun(state.running, updateInProgress || remoteUpdateInProgress);
  $("updateExtBtn").disabled = !canStart;
  $("startRunBtn").disabled = !canStart;
  $("loadManualUrlBtn").disabled = !canStart;
}

function requestExtensionUpdateLock() {
  const requestId = ++updateLockRequestId;
  const lockId = `${Date.now()}-${Math.random().toString(36).slice(2)}-${requestId}`;
  return new Promise((resolve, reject) => {
    const timeoutId = setTimeout(() => {
      pendingUpdateLockRequests.delete(requestId);
      reject(new Error("Timed out while reserving the extension for updating."));
    }, 10000);
    pendingUpdateLockRequests.set(requestId, { resolve, reject, timeoutId, lockId });
    if (!postContextMessage({ type: "UPDATE_LOCK_START", requestId, lockId })) {
      pendingUpdateLockRequests.delete(requestId);
      clearTimeout(timeoutId);
      reject(new Error("The background connection is unavailable. Try again."));
    }
  });
}

function releaseExtensionUpdateLock() {
  if (!extensionUpdateLockId) return;
  if (updateLockRenewalTimer !== null) clearTimeout(updateLockRenewalTimer);
  updateLockRenewalTimer = null;
  postContextMessage({ type: "UPDATE_LOCK_END", lockId: extensionUpdateLockId }, { queueWhenDisconnected: true });
  extensionUpdateLockId = null;
}

function applyRemoteRunStatus(status) {
  if (!status) return;
  if (status.running) tabInspectionGeneration += 1;
  const previousRunnerStatus = runnerStatus;
  const wasRunnerRunning = Boolean(previousRunnerStatus?.running);
  runnerStatus = status;
  restoreContextForNewRunnerRun(previousRunnerStatus, status, restoreRunnerContext);
  const localOperationOwnsUi = localOperationOwnsPanel(Boolean(state.abortController), status.running);
  if (!localOperationOwnsUi) {
    state.running = Boolean(status.running) || Boolean(state.abortController);
    syncUpdateButtonDisabledState();
    $("stopRunBtn").hidden = !state.running;
    $("progressPanel").hidden = !state.running && !status.detail;
    if (status.running) $("actionCard").hidden = false;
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
  }
  if (Array.isArray(status.volumes)) {
    const volumeSignature = getBackgroundVolumeSignature(status.volumes);
    if (volumeSignature !== backgroundVolumeSignature) {
      state.generatedBlobs = mergeGeneratedVolumes(state.generatedBlobs, status.volumes);
      backgroundVolumeSignature = volumeSignature;
      renderVolumesList();
    }
  }
  if (wasRunnerRunning && !status.running) {
    const seriesId = status.context?.state?.seriesId || state.seriesId;
    if (state.seriesId !== seriesId) return;
    hydrateFromCachedSeries(seriesId)
      .then((hydrated) => {
        if (!hydrated || state.seriesId !== seriesId) return;
        renderStoryState();
      })
      .catch((err) => showBanner(`Could not refresh cached chapter controls: ${err.message}`, "error"));
  }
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

function getManualVolumeBreaks(maxChapters, { ignoreOutOfRange = false } = {}) {
  const raw = $("volumeBreaksInput").value.trim();
  if (!raw) return [];
  const parsed = raw.split(",").map((part) => Number(part.trim()));
  if (parsed.some((value) => !Number.isInteger(value) || value < 1) || new Set(parsed).size !== parsed.length) {
    showBanner("Volume split positions must be unique positive chapter counts separated by commas.", "error");
    return null;
  }
  const breaks = [...parsed]
    .filter((value) => !ignoreOutOfRange || value <= maxChapters)
    .sort((a, b) => a - b);
  const chunkSize = Math.max(1, parseInt($("chunkSizeInput").value, 10) || 100);
  const maxSpan = chunkSize + getVolumeBoundaryWindow(chunkSize);
  if (breaks.some((value, index) => value > maxChapters || value - (breaks[index - 1] || 0) > maxSpan)) {
    showBanner(`Each split must be within ${maxSpan} chapters of the previous split and within this grab.`, "error");
    return null;
  }
  return breaks;
}

function getCachedChapterIndex(entry, chapters) {
  if (!entry) return -1;
  const urlIndex = chapters.findIndex((chapter) => chapter.url === entry.url);
  if (urlIndex >= 0 || !entry.chapterId) return urlIndex;
  return chapters.findIndex((chapter) =>
    String(chapter.chapterId) === String(entry.chapterId) &&
    String(chapter.seriesId || state.seriesId) === String(entry.seriesId || state.seriesId));
}

function mapManualBreaksToCachedChapters(chapters) {
  const selectionLimit = state.grabAllRemaining
    ? 5000
    : Math.max(1, parseInt($("totalToGrabInput").value, 10) || 100);
  const breaks = getManualVolumeBreaks(selectionLimit, { ignoreOutOfRange: true });
  if (breaks == null || breaks.length === 0) return breaks;

  const startIndex = state.tocEntries.findIndex((entry) => entry.url === state.startUrl);
  if (startIndex < 0) {
    showBanner("Manual split positions need the loaded chapter list to map them onto cached chapters.", "error");
    return null;
  }

  const selectedEntries = state.tocEntries.slice(startIndex, startIndex + selectionLimit);
  return breaks.flatMap((position) => {
    const index = getCachedChapterIndex(selectedEntries[position - 1], chapters);
    return index >= 0 ? [index + 1] : [];
  });
}

function autoDiscoverVolumeBoundaries() {
  if (!state.tocEntries.length) {
    showBanner("Load the full chapter list before auto-discovering editable split points.", "info");
    return;
  }
  const startUrlIndex = state.tocEntries.findIndex((entry) => entry.url === state.startUrl);
  const startIndex = startUrlIndex >= 0
    ? startUrlIndex
    : state.startBySeriesIndex
      ? Math.max(0, Math.max(1, parseInt($("startNumberInput").value, 10) || 1) - 1)
      : -1;
  if (startIndex < 0) {
    showBanner("The selected starting chapter is not in the loaded chapter list. Choose it from the list, then scan again.", "info");
    return;
  }
  const requested = state.grabAllRemaining
    ? Math.min(5000, state.tocEntries.length - startIndex)
    : Math.max(1, parseInt($("totalToGrabInput").value, 10) || 100);
  const chapters = state.tocEntries.slice(startIndex, startIndex + requested);
  const chunkSize = Math.max(1, parseInt($("chunkSizeInput").value, 10) || 100);
  const suggestions = discoverVolumeBoundarySuggestions(chapters, { chunkSize });
  $("volumeBreaksInput").value = suggestions.map(({ afterIndex }) => afterIndex).join(", ");
  $("volumeBoundaryPreview").textContent = suggestions.length
    ? suggestions.map(({ afterIndex, title, type }, index) => {
      const reason = type === "book" ? "New book" : type === "interlude" ? "Interlude" : "Size limit";
      return `EPUB ${index + 1}: after #${afterIndex} · ${reason}${title ? ` · ${title}` : ""}`;
    }).join("\n")
    : "This selection fits in one EPUB; no split is needed.";
  showBanner(`Suggested ${suggestions.length} editable EPUB split point(s) from chapter titles.`, "success");
}

function markVolumeBoundarySuggestionsStale() {
  if ($("volumeBreaksInput").value.trim()) {
    $("volumeBoundaryPreview").textContent = "Settings changed. Re-run auto-discover to refresh the split suggestions; the edited positions remain active.";
  }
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
    const maxVolumeSize = chunkSize + getVolumeBoundaryWindow(chunkSize);
    $("volumePreviewHint").textContent = `Will fetch all remaining chapters from Ch. ${startNum} onwards in EPUBs around ${chunkSize} chapters each (up to ${maxVolumeSize})`;
    return;
  }

  const volCount = Math.ceil(grabCount / chunkSize);
  const maxVolumeSize = chunkSize + getVolumeBoundaryWindow(chunkSize);
  const endNum = startNum + grabCount - 1;
  const delaySec = Math.max(2, parseFloat($("delaySecondsInput").value) || 7.5);
  const estMs = Math.max(0, grabCount - 1) * (delaySec * 1000 + 650) + 800;
  $("volumePreviewHint").textContent = `About ${volCount} EPUB${volCount === 1 ? "" : "s"} (Ch. ${startNum}–${endNum}, around ${chunkSize} chapters each, up to ${maxVolumeSize}) · ~${formatEtaDuration(estMs)} uncached`;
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
    if (!state.seriesId) {
      state.newestCachedChapter = null;
      updateCachedStartButton();
    }
    return null;
  }
  const chapters = await cache.getChaptersForSeries(seriesId);
  const result = applyNewestCachedChapterIfCurrent(state, seriesId, state.seriesId, chapters);
  if (!result.applied) return null;
  updateCachedStartButton();
  return result.chapter;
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
  markVolumeBoundarySuggestionsStale();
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

function restoreRunnerContext(context) {
  const runState = context?.state;
  if (!runState?.seriesId) return;
  const seriesChanged = state.seriesId !== runState.seriesId;
  // A local TOC request owns this panel's story context until its response is
  // saved. A remote run for another story must not redirect that in-flight save.
  if (seriesChanged && state.abortController) return;
  if (seriesChanged) {
    resetRunnerSeriesState(state);
    selectedCacheChapterIds.clear();
    $("cacheChapterFilterInput").value = "";
    $("volumeBreaksInput").value = "";
    $("volumeBoundaryPreview").textContent = "";
    state.skippedChapterUrls = new Set();
    markSkippedChapterSelectionChanged();
    $("tocPickerWrap").hidden = true;
  }
  for (const key of [
    "mode", "seriesId", "seriesUrl", "title", "author", "coverUrl", "description", "genres",
    "totalChapters", "firstChapterUrl", "continueChapterUrl", "continueChapterLabel",
    "tocEntries", "startBySeriesIndex", "startUrl", "startLabel", "grabAllRemaining",
  ]) {
    if (Object.hasOwn(runState, key)) state[key] = runState[key];
  }
  $("startNumberInput").value = context.startNumber || 1;
  if (context.totalToGrab) $("totalToGrabInput").value = context.totalToGrab;
  $("totalToGrabInput").disabled = Boolean(state.grabAllRemaining);
  document.querySelectorAll("[data-grab]").forEach((chip) => {
    const selected = state.grabAllRemaining
      ? chip.getAttribute("data-grab") === "all"
      : chip.getAttribute("data-grab") === String(context.totalToGrab || 100);
    chip.classList.toggle("active", selected);
  });
  if (context.chunkSize) $("chunkSizeInput").value = context.chunkSize;
  if (Array.isArray(context.manualBreaks)) {
    $("volumeBreaksInput").value = context.manualBreaks.join(", ");
    $("volumeBoundaryPreview").textContent = context.manualBreaks.length
      ? "Restored split positions for the active run."
      : "Automatic title-aware splitting is active for this run.";
  }
  if (Array.isArray(context.skipUrls)) {
    state.skippedChapterUrls = new Set(context.skipUrls);
    markSkippedChapterSelectionChanged();
  }
  renderSkippedChapterList();
  if (Number.isFinite(context.delaySeconds)) $("delaySecondsInput").value = context.delaySeconds;
  if (context.options) {
    if (typeof context.options.removeAuthorNotes === "boolean") $("optRemoveAuthorNotes").checked = context.options.removeAuthorNotes;
    if (typeof context.options.cleanDividers === "boolean") $("optCleanDividers").checked = context.options.cleanDividers;
    if (typeof context.options.flattenTables === "boolean") $("optFlattenTables").checked = context.options.flattenTables;
    if (typeof context.options.includeCover === "boolean") $("optIncludeCover").checked = context.options.includeCover;
  }
  $("startChapterLabel").textContent = state.startLabel || state.startUrl || "—";
  renderStoryState();
  if (Array.isArray(state.tocEntries) && state.tocEntries.length > 0) {
    $("tocPickerWrap").hidden = false;
    renderTocDropdown($("tocFilterInput").value);
  }
  const applyOverrides = () => {
    if (context.titleOverride) $("titleInput").value = context.titleOverride;
    if (context.authorOverride) $("authorInput").value = context.authorOverride;
  };
  applyOverrides();
  if (seriesChanged) {
    const seriesId = runState.seriesId;
    hydrateFromCachedSeries(seriesId).then((hydrated) => {
      if (!hydrated || state.seriesId !== seriesId) return;
      if (state.tocEntries.length > 0) {
        $("tocPickerWrap").hidden = false;
        renderTocDropdown($("tocFilterInput").value);
      }
      renderStoryState();
      applyOverrides();
    }).catch(() => {});
  }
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

function loadSkippedChapterUrls(seriesId, inspectionGeneration = null) {
  const key = skippedChapterStorageKey(seriesId);
  const selectionRevision = skippedChapterSelectionRevision;
  const load = chrome.storage.local.get(key).then((stored) => {
    if (state.seriesId !== seriesId ||
        selectionRevision !== skippedChapterSelectionRevision ||
        (inspectionGeneration !== null && !isCurrentIdleInspection(inspectionGeneration))) return false;
    state.skippedChapterUrls = new Set(Array.isArray(stored[key]) ? stored[key] : []);
    markSkippedChapterSelectionChanged();
    renderSkippedChapterList();
    return true;
  });
  const loads = pendingSkippedChapterLoads.get(seriesId) || new Set();
  pendingSkippedChapterLoads.set(seriesId, loads);
  let trackedLoad;
  trackedLoad = load.finally(() => {
    loads.delete(trackedLoad);
    if (loads.size === 0) pendingSkippedChapterLoads.delete(seriesId);
  });
  loads.add(trackedLoad);
  return trackedLoad;
}

async function waitForSkippedChapterState(seriesId) {
  while (state.seriesId === seriesId) {
    const selectionRevision = skippedChapterSelectionRevision;
    const saveQueue = skippedChapterSaveQueue;
    const loads = [...(pendingSkippedChapterLoads.get(seriesId) || [])];
    await Promise.all([...loads, saveQueue]);
    if (state.seriesId !== seriesId) return false;
    if (skippedChapterSaveQueue === saveQueue &&
        !(pendingSkippedChapterLoads.get(seriesId)?.size) &&
        skippedChapterSelectionRevision === selectionRevision) return true;
  }
  return false;
}

function markSkippedChapterSelectionChanged() {
  skippedChapterSelectionRevision += 1;
}

function resetSkippedChapterSelectionForStoryChange(previousSeriesId) {
  if (previousSeriesId === state.seriesId) return;
  state.skippedChapterUrls = new Set();
  markSkippedChapterSelectionChanged();
  renderSkippedChapterList();
}

async function saveSkippedChapterUrls() {
  const seriesId = state.seriesId;
  if (!seriesId) return;
  const key = skippedChapterStorageKey(seriesId);
  const urls = [...state.skippedChapterUrls];
  skippedChapterSaveQueue = skippedChapterSaveQueue
    .catch(() => {})
    .then(() => chrome.storage.local.set({ [key]: urls }));
  await skippedChapterSaveQueue;
}

function renderSkippedChapterList() {
  const list = $("skipChapterList");
  const needle = $("skipChapterFilterInput").value.trim().toLowerCase();
  list.replaceChildren();
  $("skipChapterSelectionSummary").textContent = `${state.skippedChapterUrls.size} skipped`;
  if (state.tocEntries.length === 0) {
    const empty = document.createElement("p");
    empty.className = "muted-xs";
    empty.textContent = "Load the full chapter list to choose chapters to skip.";
    list.appendChild(empty);
    return;
  }

  const filtered = state.tocEntries.filter((entry) =>
    !needle || String(entry.title || "").toLowerCase().includes(needle) || String(entry.index).includes(needle)
  );
  for (const entry of filtered) {
    const row = document.createElement("label");
    row.className = "cache-chapter-row";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = state.skippedChapterUrls.has(entry.url);
    checkbox.dataset.chapterUrl = entry.url;
    const title = document.createElement("span");
    title.textContent = `#${entry.index} · ${entry.title}`;
    row.append(checkbox, title);
    list.appendChild(row);
  }
  if (filtered.length === 0) {
    const empty = document.createElement("p");
    empty.className = "muted-xs";
    empty.textContent = "No chapters match this filter.";
    list.appendChild(empty);
  }
}

async function hydrateFromCachedSeries(seriesId) {
  const result = await hydrateCachedSeriesState(state, seriesId, {
    getSelectedSeriesId: () => state.seriesId,
    getSeries: (id) => cache.getSeries(id),
    getChapters: (id) => cache.getChaptersForSeries(id),
  });
  if (result.applied) updateCachedStartButton();
  return result.applied;
}

function isCurrentIdleInspection(generation) {
  return generation === tabInspectionGeneration && !state.running && !runnerStatus?.running;
}

async function applyParsedDocument(doc, url, rawHtml = null, tabId = null, inspectionGeneration = null) {
  const generation = inspectionGeneration ?? ++tabInspectionGeneration;
  if (!isCurrentIdleInspection(generation)) return;
  if (state.running || runnerStatus?.running) return;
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
    resetSkippedChapterSelectionForStoryChange(previousSeriesId);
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
    if (!isCurrentIdleInspection(generation)) return;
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
    if (!isCurrentIdleInspection(generation)) return;
    const newestCachedChapter = state.newestCachedChapter;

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
    resetSkippedChapterSelectionForStoryChange(previousSeriesId);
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
      if (!isCurrentIdleInspection(generation)) return;
    }

    await hydrateFromCachedSeries(state.seriesId);
    if (!isCurrentIdleInspection(generation)) return;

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
    $("skipChapterFilterInput").value = "";
    $("volumeBreaksInput").value = "";
    $("volumeBoundaryPreview").textContent = "";
  }
  await loadSkippedChapterUrls(state.seriesId, generation);
  if (!isCurrentIdleInspection(generation)) return;
  renderStoryState();
}

async function detectActiveTab({ silentIfNonScribble = false } = {}) {
  const generation = ++tabInspectionGeneration;
  const isCurrent = () => isCurrentIdleInspection(generation);
  if (state.running || runnerStatus?.running) return;
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!isCurrent()) return;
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
    if (!isCurrent()) return;

    if (!inj?.result?.html) {
      throw new Error("Could not read active tab HTML.");
    }

    const inspectedInfo = classifyScribbleUrl(inj.result.href);
    if (inspectedInfo.kind === "other") return;
    const doc = parseSafeHtml(inj.result.html);
    await applyParsedDocument(doc, inj.result.href, inj.result.html, tab.id, generation);
  } catch (err) {
    if (!isCurrent()) return;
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
    );
    if (!sent) {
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
  postContextMessage({ type: "CLEAR_VOLUMES" }, { queueWhenDisconnected: true });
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
  const includedChapters = volumeDescriptor.chapters.filter((chapter) => !chapter.omitFromEpub);
  if (includedChapters.length === 0) return false;
  const epubBytes = await buildEpubBytes({
    title: volumeDescriptor.bookTitle,
    seriesTitle: $("titleInput").value.trim() || state.title || "Untitled Series",
    volumeIndex: volumeDescriptor.volumeIndex,
    author: $("authorInput").value.trim() || state.author || "Unknown Author",
    description: state.description,
    genres: state.genres,
    language: "en",
    cover: coverAsset,
    chapters: includedChapters,
    cleanerOptions: getCleanerOptions(),
  });
  await triggerBrowserDownload(epubBytes, volumeDescriptor.filename);
  return true;
}

function buildBackgroundRunConfig() {
  const enteredTitle = $("titleInput").value.trim();
  const enteredAuthor = $("authorInput").value.trim();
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
    titleOverride: enteredTitle && enteredTitle !== state.title ? enteredTitle : "",
    authorOverride: enteredAuthor && enteredAuthor !== state.author ? enteredAuthor : "",
    startNumber: Math.max(1, parseInt($("startNumberInput").value, 10) || 1),
    totalToGrab: Math.max(1, parseInt($("totalToGrabInput").value, 10) || 100),
    chunkSize: Math.max(1, parseInt($("chunkSizeInput").value, 10) || 100),
    skipUrls: [...state.skippedChapterUrls],
    manualBreaks: getManualVolumeBreaks(state.grabAllRemaining ? 5000 : Math.max(1, parseInt($("totalToGrabInput").value, 10) || 100)) || [],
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
  if (!canStartBackgroundRun(state.running, updateInProgress)) return;
  if (!state.startUrl && !(state.mode === "series" && state.seriesUrl)) {
    showBanner("Choose a starting chapter first (or click Load Full Chapter List).", "error");
    return;
  }
  const requestedChapters = state.grabAllRemaining
    ? 5000
    : Math.max(1, parseInt($("totalToGrabInput").value, 10) || 100);
  if (getManualVolumeBreaks(requestedChapters) === null) return;
  const requestedSeriesId = state.seriesId;
  try {
    if (!(await waitForSkippedChapterState(requestedSeriesId))) {
      showBanner("The story changed while preparing the download. Review the selection and start again.", "info");
      return;
    }
  } catch (err) {
    showBanner(`Could not load or save skipped chapter selections: ${err.message}`, "error");
    return;
  }
  const currentRequestedChapters = state.grabAllRemaining
    ? 5000
    : Math.max(1, parseInt($("totalToGrabInput").value, 10) || 100);
  if (getManualVolumeBreaks(currentRequestedChapters) === null) return;
  const config = JSON.parse(JSON.stringify(buildBackgroundRunConfig()));
  const seriesId = config.state.seriesId;
  const selectionRevision = skippedChapterSelectionRevision;
  const manualBreaksInput = $("volumeBreaksInput").value;
  await savePrefs();
  if (!canStartBackgroundRun(state.running, updateInProgress)) return;
  if (state.seriesId !== seriesId || skippedChapterSelectionRevision !== selectionRevision ||
      JSON.stringify(buildBackgroundRunConfig()) !== JSON.stringify(config) ||
      $("volumeBreaksInput").value !== manualBreaksInput) {
    showBanner("The story or run settings changed while preparing the download. Review the selection and start again.", "info");
    return;
  }
  $("startRunBtn").disabled = true;
  $("updateExtBtn").disabled = true;
  showBanner("Starting background download…", "info");
  postContextMessage({ type: "START_RUN", config }, { queueWhenDisconnected: true });
}

async function handleLoadFullToc() {
  if (state.running || updateInProgress || remoteUpdateInProgress || !state.seriesUrl) return;
  updateInProgress = true;
  syncUpdateButtonDisabledState();
  let operationLockAcquired = false;
  try {
    const lock = await requestExtensionUpdateLock();
    if (!lock.acquired) {
      showBanner(lock.message || "Another operation is already running.", "info");
      return;
    }
    operationLockAcquired = true;
  } catch (err) {
    showBanner(`Could not reserve the extension for loading the chapter list: ${err.message}`, "error");
    return;
  } finally {
    if (!operationLockAcquired) {
      updateInProgress = false;
      syncUpdateButtonDisabledState();
    }
  }
  const ac = new AbortController();
  state.running = true;
  syncUpdateButtonDisabledState();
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
    renderSkippedChapterList();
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
    $("etaText").hidden = true;
    try {
      await fetcher.clearNavigationHeaders();
    } catch (err) {
      showBanner(`Could not clear temporary navigation headers: ${err.message}`, "error");
    }
    $("waitCountdownText").hidden = true;
    state.abortController = null;
    if (runnerStatus?.running) applyRemoteRunStatus(runnerStatus);
    else {
      state.running = false;
      syncUpdateButtonDisabledState();
    }
    $("loadFullTocBtn").disabled = state.running;
    if (!state.running) {
      $("stopRunBtn").hidden = true;
      $("progressPanel").hidden = true;
    }
    refreshCacheBadges().catch((err) => showBanner(`Could not refresh cached chapter controls: ${err.message}`, "error"));
    releaseExtensionUpdateLock();
    updateInProgress = false;
    syncUpdateButtonDisabledState();
  }
}

async function handleRepackCached() {
  if (!state.seriesId || state.running) return;
  const seriesId = state.seriesId;
  const selectionRevision = skippedChapterSelectionRevision;
  const runConfig = JSON.stringify(buildBackgroundRunConfig());
  const manualBreaksInput = $("volumeBreaksInput").value;
  const selectionIsCurrent = () => state.seriesId === seriesId &&
    skippedChapterSelectionRevision === selectionRevision &&
    JSON.stringify(buildBackgroundRunConfig()) === runConfig &&
    $("volumeBreaksInput").value === manualBreaksInput &&
    !state.running && !runnerStatus?.running && !updateInProgress;
  const cachedChapters = await cache.getChaptersForSeries(seriesId);
  if (!selectionIsCurrent()) {
    showBanner("The story or run settings changed while cached chapters were loading. Review the selection and re-pack again.", "info");
    return;
  }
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
  const skippedChapterIds = new Set(state.tocEntries
    .filter((entry) => state.skippedChapterUrls.has(entry.url) && entry.chapterId)
    .map((entry) => `${entry.seriesId || state.seriesId}:${entry.chapterId}`));
  ordered = ordered.map((chapter) => ({
    ...chapter,
    omitFromEpub: state.skippedChapterUrls.has(chapter.url) ||
      (chapter.chapterId && skippedChapterIds.has(`${chapter.seriesId || state.seriesId}:${chapter.chapterId}`)),
  }));
  const skippedCount = ordered.filter((chapter) => chapter.omitFromEpub).length;

  const chunkSize = Math.max(1, parseInt($("chunkSizeInput").value, 10) || 100);
  // Split positions are relative to the selected grab, while a re-pack may
  // include older or newer cached chapters. Map each cut by chapter identity.
  const manualBreaks = mapManualBreaksToCachedChapters(ordered);
  if (manualBreaks == null) return;
  const firstNum = extractChapterNumberFromTitle(ordered[0]?.title) || 1;
  const volumes = chunkChaptersIntoVolumes(ordered, {
    chunkSize,
    startNumber: firstNum,
    seriesTitle: $("titleInput").value.trim() || state.title || "Series",
    manualBreaks,
  });

  const coverAsset = await maybeFetchCoverBytes(null);
  if (!selectionIsCurrent()) {
    showBanner("The story or run settings changed while preparing the EPUBs. Review the selection and re-pack again.", "info");
    return;
  }
  let emittedVolumes = 0;
  for (const vol of volumes) {
    if (await emitVolume(vol, coverAsset)) emittedVolumes += 1;
  }
  showBanner(
    `Re-packed ${ordered.length - skippedCount} chapter(s) into ${emittedVolumes} EPUB volume(s); ${skippedCount} selected chapter(s) skipped.`,
    "success"
  );
}

// Wire Event Listeners
$("detectTabBtn").addEventListener("click", () => detectActiveTab({ silentIfNonScribble: false }));

$("updateExtBtn").addEventListener("click", async (event) => {
  if (!canStartBackgroundRun(state.running, updateInProgress || remoteUpdateInProgress)) return;
  const btn = $("updateExtBtn");
  updateInProgress = true;
  preserveUpdateLockOnHide = false;
  syncUpdateButtonDisabledState();
  let installationScheduled = false;
  try {
    const lock = await requestExtensionUpdateLock();
    if (!lock.acquired) {
      showBanner(lock.message || "The extension cannot be updated while another operation is active.", "info");
      return;
    }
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
      onStatus: (msg) => {
        if (msg.startsWith("Writing v")) preserveUpdateLockOnHide = true;
        showBanner(msg, "info");
      },
    });
    installationScheduled = true;
  } catch (err) {
    if (err?.name !== "AbortError") {
      showBanner(`Update failed: ${err.message}`, "error");
    }
  } finally {
    if (!installationScheduled) {
      preserveUpdateLockOnHide = false;
      releaseExtensionUpdateLock();
      updateInProgress = false;
      syncUpdateButtonDisabledState();
    }
  }
});

$("loadManualUrlBtn").addEventListener("click", async () => {
  if (!canStartBackgroundRun(state.running, updateInProgress || remoteUpdateInProgress)) return;
  const url = $("manualUrlInput").value.trim();
  const info = classifyScribbleUrl(url);
  if (info.kind === "other") {
    showBanner("Please enter a valid scribblehub.com series or chapter URL.", "error");
    return;
  }
  updateInProgress = true;
  syncUpdateButtonDisabledState();
  let operationLockAcquired = false;
  try {
    const lock = await requestExtensionUpdateLock();
    if (!lock.acquired) {
      showBanner(lock.message || "Another operation is already running.", "info");
      return;
    }
    operationLockAcquired = true;
    showBanner("Loading page…", "info");
    const doc = await fetcher.fetchDocument(info.canonicalUrl, { skipRateLimit: true });
    await applyParsedDocument(doc, info.canonicalUrl, null, null);
  } catch (err) {
    showBanner(`Failed to load URL: ${err.message}`, "error");
  } finally {
    $("etaText").hidden = true;
    if (operationLockAcquired) {
      try {
        await fetcher.clearNavigationHeaders();
      } catch (err) {
        showBanner(`Could not clear temporary navigation headers: ${err.message}`, "error");
      }
      releaseExtensionUpdateLock();
    }
    updateInProgress = false;
    syncUpdateButtonDisabledState();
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
$("discoverVolumeBoundariesBtn").addEventListener("click", autoDiscoverVolumeBoundaries);
$("volumeBreaksInput").addEventListener("input", () => {
  $("volumeBoundaryPreview").textContent = "Edited split positions will be used for this grab.";
});

$("tocFilterInput").addEventListener("input", (e) => {
  renderTocDropdown(e.target.value);
});

$("skipChapterFilterInput").addEventListener("input", renderSkippedChapterList);

$("skipChapterList").addEventListener("change", async (event) => {
  const checkbox = event.target.closest("input[data-chapter-url]");
  if (!checkbox) return;
  if (checkbox.checked) state.skippedChapterUrls.add(checkbox.dataset.chapterUrl);
  else state.skippedChapterUrls.delete(checkbox.dataset.chapterUrl);
  markSkippedChapterSelectionChanged();
  await saveSkippedChapterUrls();
  $("skipChapterSelectionSummary").textContent = `${state.skippedChapterUrls.size} skipped`;
});

$("findAnnouncementChaptersBtn").addEventListener("click", async () => {
  const matches = state.tocEntries.filter((entry) => /\bannouncements?\b/i.test(entry.title));
  for (const entry of matches) state.skippedChapterUrls.add(entry.url);
  if (matches.length) markSkippedChapterSelectionChanged();
  renderSkippedChapterList();
  await saveSkippedChapterUrls();
  showBanner(matches.length
    ? `Selected ${matches.length} announcement chapter(s) to skip. Review the list before downloading.`
    : "No announcement chapters found in the loaded chapter list.", matches.length ? "success" : "info");
});

$("clearSkippedChaptersBtn").addEventListener("click", async () => {
  state.skippedChapterUrls.clear();
  markSkippedChapterSelectionChanged();
  renderSkippedChapterList();
  await saveSkippedChapterUrls();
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
    markVolumeBoundarySuggestionsStale();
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
    if (["startNumberInput", "totalToGrabInput", "chunkSizeInput"].includes(id)) {
      markVolumeBoundarySuggestionsStale();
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
  if (state.abortController) state.abortController.abort();
  if (!state.abortController || runnerStatus?.running) {
    postContextMessage({ type: "STOP_RUN" }, { queueWhenDisconnected: true });
  }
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
