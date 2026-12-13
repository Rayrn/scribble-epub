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
import {
  DEFAULT_DELAY_MS,
  ScribbleFetcher,
  classifyScribbleUrl,
  extractChapterNumberFromTitle,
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
import {
  MAX_CHAPTERS_PER_RUN,
  buildVolumeEpub,
  createChapterSkipMatcher,
  formatDuration,
} from "./lib/run-controller.js";

/** Story fields a background run needs, and that a reopened panel restores from it. */
const RUN_STATE_KEYS = [
  "mode", "seriesId", "seriesUrl", "title", "author", "coverUrl", "description", "genres",
  "totalChapters", "firstChapterUrl", "continueChapterUrl", "continueChapterLabel",
  "tocEntries", "startBySeriesIndex", "startUrl", "startLabel", "grabAllRemaining",
];
const SKIPPED_CHAPTERS_STORAGE_KEY = "skippedChapterUrlsBySeries";
const OPERATION_LOCK = "scribble-epub-operation";
const OPERATION_BUSY_MESSAGE = "Another download, update or chapter-list load is in progress. Try again when it finishes.";
const skippedChapterStorageKey = (seriesId) => `${SKIPPED_CHAPTERS_STORAGE_KEY}:${encodeURIComponent(seriesId)}`;
// Every story's saved skip selection, loaded at boot and kept current from storage changes.
const savedSkipSelections = new Map();
let runnerStatusCount = 0;
let activeLaunch = null;
let runnerStatus = null;
let tabInspectionGeneration = 0;
let backgroundVolumeSignature = null;
let runnerVolumeClear = Promise.resolve();

/** Send a request to the service worker or runner, turning an `{ error }` reply into a rejection. */
async function request(message) {
  const result = await chrome.runtime.sendMessage(message);
  if (result?.error) throw new Error(result.error);
  return result;
}

// Status broadcast by the runner. Never answer here: the runner or the service worker does.
chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === "RUNNER_STATUS") applyRemoteRunStatus(message.status);
});

// No runner answers when none is open, which means nothing is running.
// A status broadcast that arrives first is newer than this reply, so the reply is dropped.
const statusesBeforeInitialReply = runnerStatusCount;
const applyInitialStatus = (status) => {
  if (runnerStatusCount === statusesBeforeInitialReply) applyRemoteRunStatus(status);
};
chrome.runtime.sendMessage({ type: "RUNNER_GET_STATUS" })
  .then((status) => applyInitialStatus(status || { running: false }), () => applyInitialStatus({ running: false }));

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

function syncUpdateButtonDisabledState() {
  const canStart = canStartBackgroundRun(state.running || Boolean(activeLaunch), updateInProgress);
  $("updateExtBtn").disabled = !canStart;
  $("startRunBtn").disabled = !canStart;
  $("loadManualUrlBtn").disabled = !canStart;
}

/**
 * Run an exclusive local operation (TOC load, manual URL fetch, re-pack, update) under the
 * extension-wide operation lock, without waiting for it. The background runner holds the lock for
 * a whole run, so downloads, updates and chapter-list loads never overlap. Chrome releases it
 * if this panel closes. `clearHeaders` drops the temporary request-header rule when `work` ends.
 */
async function withOperationLock(work, { clearHeaders = false } = {}) {
  updateInProgress = true;
  syncUpdateButtonDisabledState();
  let reserved = false;
  try {
    return await navigator.locks.request(OPERATION_LOCK, { ifAvailable: true }, async (lock) => {
      if (!lock) {
        showBanner(OPERATION_BUSY_MESSAGE, "info");
        return undefined;
      }
      reserved = true;
      let keepLocked = false;
      try {
        return await work({ keepLock: () => { keepLocked = true; } });
      } finally {
        if (clearHeaders) await clearNavigationHeadersSafe();
        // A started update keeps the lock, and the controls disabled, until the extension reloads.
        if (keepLocked) await new Promise(() => {});
      }
    });
  } catch (err) {
    if (reserved) throw err;
    showBanner(`Could not reserve the extension for this operation: ${err.message}`, "error");
    return undefined;
  } finally {
    updateInProgress = false;
    syncUpdateButtonDisabledState();
  }
}

async function clearNavigationHeadersSafe() {
  try {
    await fetcher.clearNavigationHeaders();
  } catch (err) {
    showBanner(`Could not clear temporary navigation headers: ${err.message}`, "error");
  }
}

function applyRemoteRunStatus(status) {
  if (!status) return;
  runnerStatusCount += 1;
  if (status.running) tabInspectionGeneration += 1;
  const previousRunnerStatus = runnerStatus;
  const wasRunnerRunning = Boolean(previousRunnerStatus?.running);
  runnerStatus = status;
  // The panel starting a run already shows its settings, including edits made since the click.
  if (!activeLaunch) restoreContextForNewRunnerRun(previousRunnerStatus, status, restoreRunnerContext);
  const localOperationOwnsUi = localOperationOwnsPanel(Boolean(state.abortController), status.running);
  if (!localOperationOwnsUi) {
    state.running = Boolean(status.running) || Boolean(state.abortController);
    syncUpdateButtonDisabledState();
    // Stop stays available while this panel is still preparing its own start.
    $("stopRunBtn").hidden = !state.running && !activeLaunch;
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
    // Skips changed while the run was active apply to the next one.
    if (applySavedSkipSelection()) renderSkippedChapterList();
    hydrateFromCachedSeries(seriesId)
      .then((hydrated) => {
        if (!hydrated || state.seriesId !== seriesId) return;
        renderStoryState();
      })
      .catch((err) => showBanner(`Could not refresh cached chapter controls: ${err.message}`, "error"));
  }
}

const $ = (id) => document.getElementById(id);

const readPositiveInt = (id, fallback) => Math.max(1, parseInt($(id).value, 10) || fallback);
const getStartNumber = () => readPositiveInt("startNumberInput", 1);
const getTotalToGrab = () => readPositiveInt("totalToGrabInput", 100);
const getChunkSize = () => readPositiveInt("chunkSizeInput", 100);
const getDelaySeconds = () => Math.max(2, parseFloat($("delaySecondsInput").value) || 7.5);
/** The most chapters the current grab can cover. */
const getSelectionLimit = () => (state.grabAllRemaining ? MAX_CHAPTERS_PER_RUN : getTotalToGrab());

/** The user's title and author edits, which override fetched metadata when set. */
function readMetadataInputs() {
  return { title: $("titleInput").value.trim(), author: $("authorInput").value.trim() };
}

function metadataOverrides() {
  const { title, author } = readMetadataInputs();
  return { titleOverride: title, authorOverride: author };
}

const EPUB_OPTION_INPUTS = [
  ["removeAuthorNotes", "optRemoveAuthorNotes"],
  ["cleanDividers", "optCleanDividers"],
  ["flattenTables", "optFlattenTables"],
  ["includeCover", "optIncludeCover"],
];

function readEpubOptions() {
  return Object.fromEntries(EPUB_OPTION_INPUTS.map(([key, id]) => [key, $(id).checked]));
}

function applyEpubOptions(options = {}) {
  for (const [key, id] of EPUB_OPTION_INPUTS) {
    if (typeof options[key] === "boolean") $(id).checked = options[key];
  }
}

const PREF_DEFAULTS = {
  chunkSize: 100,
  totalToGrab: 100,
  delaySeconds: 7.5,
  removeAuthorNotes: true,
  cleanDividers: true,
  flattenTables: true,
  includeCover: true,
  theme: "system",
};

async function loadPrefs() {
  try {
    const saved = await chrome.storage.local.get(PREF_DEFAULTS);
    $("chunkSizeInput").value = saved.chunkSize;
    $("totalToGrabInput").value = saved.totalToGrab;
    $("delaySecondsInput").value = saved.delaySeconds;
    applyEpubOptions(saved);
    applyTheme(saved.theme);
    fetcher.setDelayMs(Number(saved.delaySeconds) * 1000);
  } catch {
    // Use HTML defaults
  }
}

async function savePrefs() {
  const prefs = {
    chunkSize: getChunkSize(),
    totalToGrab: getTotalToGrab(),
    delaySeconds: getDelaySeconds(),
    ...readEpubOptions(),
  };
  fetcher.setDelayMs(prefs.delaySeconds * 1000);
  try {
    await chrome.storage.local.set(prefs);
  } catch {
    // Non-fatal
  }
}

/**
 * Edited split positions within the grab, sorted. Gaps of any size are allowed; positions past
 * the grab are ignored. Returns null (with an error banner unless quiet) when the input is invalid.
 */
function getManualVolumeBreaks(maxChapters, { quiet = false } = {}) {
  const raw = $("volumeBreaksInput").value.trim();
  if (!raw) return [];
  const parsed = raw.split(",").map((part) => Number(part.trim()));
  if (parsed.some((value) => !Number.isInteger(value) || value < 1) || new Set(parsed).size !== parsed.length) {
    if (!quiet) showBanner("Volume split positions must be unique positive chapter counts separated by commas.", "error");
    return null;
  }
  return parsed.filter((value) => value <= maxChapters).sort((a, b) => a - b);
}

function describeEditedSplits() {
  const limit = getSelectionLimit();
  const breaks = getManualVolumeBreaks(limit, { quiet: true });
  if (breaks === null) return "Split positions must be unique positive chapter counts separated by commas.";
  const ignored = $("volumeBreaksInput").value.split(",").filter((part) => part.trim()).length - breaks.length;
  return ignored > 0
    ? `Edited split positions will be used for this grab; ${ignored} position(s) after chapter ${limit} are ignored.`
    : "Edited split positions will be used for this grab.";
}

function getCachedChapterIndex(entry, chapters, seriesId = state.seriesId) {
  if (!entry) return -1;
  const urlIndex = chapters.findIndex((chapter) => chapter.url === entry.url);
  if (urlIndex >= 0 || !entry.chapterId) return urlIndex;
  return chapters.findIndex((chapter) =>
    String(chapter.chapterId) === String(entry.chapterId) &&
    String(chapter.seriesId || seriesId) === String(entry.seriesId || seriesId));
}

/**
 * Split positions are relative to the selected grab, while a re-pack may include older or
 * newer cached chapters, so map each cut onto the cached list by chapter identity.
 */
function mapManualBreaksToCachedChapters(chapters, { breaks, tocEntries, startUrl, selectionLimit, seriesId }) {
  if (breaks.length === 0) return breaks;
  const startIndex = tocEntries.findIndex((entry) => entry.url === startUrl);
  if (startIndex < 0) {
    showBanner("Manual split positions need the loaded chapter list to map them onto cached chapters.", "error");
    return null;
  }

  const selectedEntries = tocEntries.slice(startIndex, startIndex + selectionLimit);
  return breaks.flatMap((position) => {
    const index = getCachedChapterIndex(selectedEntries[position - 1], chapters, seriesId);
    return index >= 0 ? [index + 1] : [];
  });
}

/** Load the chapter list for a discovery action when it is not loaded yet, keeping the chosen start. */
async function ensureTocLoaded() {
  if (state.tocEntries.length) return true;
  if (!state.seriesUrl) {
    showBanner("Open the story's series page (or a chapter linked to it) so its chapter list can be loaded.", "info");
    return false;
  }
  if (state.running || updateInProgress) {
    showBanner("Wait for the current download or update to finish before loading the chapter list.", "info");
    return false;
  }
  return (await handleLoadFullToc({ keepStartPoint: true })) && state.tocEntries.length > 0;
}

/** Position of the grab's first chapter in the loaded chapter list, or -1 when it is not listed. */
function getGrabStartIndex() {
  const startUrlIndex = state.tocEntries.findIndex((entry) => entry.url === state.startUrl);
  if (startUrlIndex >= 0) return startUrlIndex;
  return state.startBySeriesIndex ? getStartNumber() - 1 : -1;
}

/**
 * Map each chapter URL that opens an EPUB in this grab to that EPUB's number. Numbers match
 * the runner's: a volume whose chapters are all skipped produces no EPUB and takes no number,
 * and each marker sits on its volume's first chapter that is not skipped.
 */
function getVolumeStartsByUrl() {
  const starts = new Map();
  const startIndex = getGrabStartIndex();
  const limit = getSelectionLimit();
  const manualBreaks = getManualVolumeBreaks(limit, { quiet: true });
  if (startIndex < 0 || manualBreaks === null) return starts;
  const chapters = state.tocEntries.slice(startIndex, startIndex + limit);
  const volumes = chunkChaptersIntoVolumes(chapters, { chunkSize: getChunkSize(), manualBreaks });
  const isSkipped = createChapterSkipMatcher(state.tocEntries, [...state.skippedChapterUrls], state.seriesId);
  for (const volume of volumes) {
    const firstIncluded = volume.chapters.find((chapter) => !isSkipped(chapter));
    if (firstIncluded) starts.set(firstIncluded.url, starts.size + 1);
  }
  return starts;
}

async function autoDiscoverVolumeBoundaries() {
  if (!state.tocEntries.length && !(await ensureTocLoaded())) return;
  const startIndex = getGrabStartIndex();
  if (startIndex < 0) {
    showBanner("The selected starting chapter is not in the loaded chapter list. Choose it from the list, then scan again.", "info");
    return;
  }
  const chapters = state.tocEntries.slice(startIndex, startIndex + getSelectionLimit());
  const suggestions = discoverVolumeBoundarySuggestions(chapters, { chunkSize: getChunkSize() });
  $("volumeBreaksInput").value = suggestions.map(({ afterIndex }) => afterIndex).join(", ");
  $("volumeBoundaryPreview").textContent = suggestions.length
    ? suggestions.map(({ afterIndex, title, type }, index) => {
      const reason = type === "book" ? "New book" : type === "interlude" ? "Interlude" : "Size limit";
      return `EPUB ${index + 1}: after #${afterIndex} · ${reason}${title ? ` · ${title}` : ""}`;
    }).join("\n")
    : "This selection fits in one EPUB; no split is needed.";
  renderSkippedChapterList();
  showBanner(`Suggested ${suggestions.length} editable EPUB split point(s) from chapter titles.`, "success");
}

function markVolumeBoundarySuggestionsStale() {
  if ($("volumeBreaksInput").value.trim()) {
    $("volumeBoundaryPreview").textContent = "Settings changed. Re-run auto-discover to refresh the split suggestions; the edited positions remain active.";
  }
  renderSkippedChapterList();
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

/**
 * How many EPUBs the grab will produce. With the chapter list loaded this runs the same split and
 * skip logic as the run. Without it, edited splits are honoured and the rest is sized by chunk.
 */
function planVolumeCount(grabCount, chunkSize) {
  // Exact only when the whole chapter list is loaded, the start is a real position in it and the
  // splits parse. A fully skipped grab is still exact: the run makes no EPUB. An index past the
  // end is left to the run to clamp, so it stays an estimate.
  const listComplete = state.totalChapters > 0 && state.tocEntries.length >= state.totalChapters;
  const startIndex = getGrabStartIndex();
  const limit = getSelectionLimit();
  if (listComplete && startIndex >= 0 && startIndex < state.tocEntries.length
    && getManualVolumeBreaks(limit, { quiet: true }) !== null) {
    // The list can hold fewer chapters than were asked for, and the run only selects those.
    const chapters = Math.min(limit, state.tocEntries.length - startIndex);
    return { count: getVolumeStartsByUrl().size, exact: true, chapters };
  }
  const breaks = getManualVolumeBreaks(grabCount, { quiet: true }) || [];
  const tail = grabCount - (breaks.at(-1) ?? 0);
  return { count: breaks.length + (tail > 0 ? Math.ceil(tail / chunkSize) : 0), exact: false, chapters: grabCount };
}

function updateVolumePreviewHint() {
  const startNum = getStartNumber();
  const chunkSize = getChunkSize();
  const grabCount = state.grabAllRemaining
    ? state.totalChapters
      ? Math.max(1, state.totalChapters - startNum + 1)
      : null
    : getTotalToGrab();

  if (grabCount == null) {
    $("volumePreviewHint").textContent = `All remaining chapters from Ch. ${startNum} onwards, split at about ${chunkSize} chapters per EPUB`;
    $("startRunBtn").textContent = "Download EPUBs";
    planSummary = `Ch. ${startNum} onwards`;
    updateDockSummary();
    return;
  }

  const { count: volCount, exact, chapters } = planVolumeCount(grabCount, chunkSize);
  const endNum = startNum + chapters - 1;
  const estMs = Math.max(0, chapters - 1) * (getDelaySeconds() * 1000 + 650) + 800;
  // Say why the grab is one EPUB or several. The size is a target, not a cap: a title-aware cut can
  // land up to a few chapters past it, so the reason follows the count and never calls it a limit.
  // Positions past the chapters actually selected are ignored by the run, so they do not count.
  const hasEditedSplits = (getManualVolumeBreaks(chapters, { quiet: true }) || []).length > 0;
  const reason = hasEditedSplits
    ? "split where you set"
    : volCount === 0
      ? "every selected chapter is skipped"
      : volCount === 1
        ? `fits in one EPUB (target ${chunkSize} chapters each)`
        : `${chapters} chapters at a target of ${chunkSize} per EPUB`;
  $("volumePreviewHint").textContent = `${exact ? "" : "About "}${volCount} EPUB${volCount === 1 ? "" : "s"} (Ch. ${startNum}–${endNum}) · ${reason} · about ${formatDuration(estMs)} to fetch if nothing is cached`;
  // Only a count taken from the loaded chapter list matches what the run produces, so the
  // button stays generic and the summary says "about" until then.
  $("startRunBtn").textContent = exact ? `Download ${volCount} EPUB${volCount === 1 ? "" : "s"}` : "Download EPUBs";
  planSummary = `${chapters} chapter${chapters === 1 ? "" : "s"} → ${exact ? "" : "about "}${volCount} EPUB${volCount === 1 ? "" : "s"} · ~${formatDuration(estMs)} uncached`;
  updateDockSummary();
}

// The Splits and Skips tab badges and the docked summary line follow the plan hint.
let planSummary = "";

function updateDockSummary() {
  const splits = $("volumeBreaksInput").value.split(",").filter((part) => part.trim()).length;
  const skipped = state.skippedChapterUrls.size;
  $("tabSplitsBadge").textContent = splits;
  $("tabSplitsBadge").hidden = splits === 0;
  $("tabSkipsBadge").textContent = skipped;
  $("tabSkipsBadge").hidden = skipped === 0;
  const extras = [];
  if (splits) extras.push(`${splits} split${splits === 1 ? "" : "s"} edited`);
  if (skipped) extras.push(`${skipped} skipped`);
  $("dockSummaryText").textContent = [planSummary, ...extras].filter(Boolean).join(" · ");
}

// Settings live in tabs; the run bar stays docked below them on every tab.
const TABS = [
  ["tabPlan", "tabBtnPlan"],
  ["tabSplits", "tabBtnSplits"],
  ["tabSkips", "tabBtnSkips"],
  ["tabOptions", "tabBtnOptions"],
];
let activeTab = "tabPlan";

function showTab(panelId, { remember = true } = {}) {
  if (remember) activeTab = panelId;
  for (const [panel, button] of TABS) {
    const selected = panel === panelId;
    $(panel).hidden = !selected;
    $(button).classList.toggle("active", selected);
    $(button).setAttribute("aria-selected", String(selected));
    $(button).setAttribute("tabindex", selected ? "0" : "-1");
  }
}

for (const [panel, button] of TABS) {
  $(button).addEventListener("click", () => showTab(panel));
  $(button).addEventListener("keydown", (event) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (!step) return;
    const next = TABS[(TABS.findIndex(([id]) => id === panel) + step + TABS.length) % TABS.length];
    showTab(next[0]);
    $(next[1]).focus();
    event.preventDefault();
  });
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
  $("exportCacheBtn").textContent = selectionCount > 0 ? `Export selected (${selectionCount})` : "Export all";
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
  cacheChapterRecords.sort(compareCachedChapterOrder);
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

function getSeriesMetadataSnapshot() {
  return {
    seriesId: state.seriesId,
    seriesUrl: state.seriesUrl,
    title: state.title,
    author: state.author,
    coverUrl: state.coverUrl,
    description: state.description,
    genres: state.genres,
    totalChapters: state.totalChapters,
  };
}

async function handleExportSeriesCache() {
  if (!state.seriesId || state.running) return;
  const cached = await cache.getChaptersForSeries(state.seriesId);
  if (cached.length === 0) {
    showBanner("There are no cached chapters for this series to export.", "info");
    return;
  }
  // Ticked chapters limit the export; with none ticked the whole series is exported.
  const chapters = selectedCacheChapterIds.size > 0
    ? cached.filter((chapter) => selectedCacheChapterIds.has(String(chapter.chapterId)))
    : cached;
  if (chapters.length === 0) {
    showBanner("None of the selected chapters are cached any more, so there is nothing to export.", "info");
    return;
  }
  const partial = chapters.length < cached.length;
  const series = await cache.getSeries(state.seriesId) || getSeriesMetadataSnapshot();
  const archive = {
    format: "scribble-hub-to-epub-cache",
    version: 1,
    exportedAt: new Date().toISOString(),
    series: buildCacheArchiveSeriesRecord(series),
    chapters,
  };
  const filename = `${sanitizeFilename(series.title || `scribblehub-${state.seriesId}`)}-cache${partial ? "-partial" : ""}.json`;
  const objectUrl = URL.createObjectURL(new Blob([JSON.stringify(archive, null, 2)], {
    type: "application/json",
  }));
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
  showBanner(`Exported ${partial ? `${chapters.length} of ${cached.length}` : chapters.length} cached chapter(s) for ${series.title || "this series"}.`, "success");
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

async function refreshCacheAfterClear() {
  selectedCacheChapterIds.clear();
  await refreshNewestCachedChapter();
  await refreshCacheBadges();
  await refreshCacheChapterList();
}

async function handleClearSelectedCache() {
  if (!state.seriesId || state.running) return;
  const chapterIds = [...selectedCacheChapterIds];
  if (chapterIds.length === 0) return;
  if (!confirm(`Clear ${chapterIds.length} selected cached chapter(s) for "${state.title || "this series"}"?`)) {
    return;
  }
  const removed = await cache.clearChaptersForSeries(state.seriesId, chapterIds);
  await refreshCacheAfterClear();
  showBanner(`Cleared ${removed} selected cached chapter(s).`, "info");
}

/** Select a start chapter and the start-mode chip that chose it. */
function chooseStartPoint(mode, startBySeriesIndex, point) {
  setActiveStartMode(mode);
  state.startBySeriesIndex = startBySeriesIndex;
  setStartPoint(point);
}

/** Start at the oldest chapter; without a known URL the runner resolves it from the TOC. */
function firstChapterStart(url) {
  return {
    url,
    label: url ? "Chapter 1 (First Chapter)" : "Chapter #1 (resolved from TOC on start)",
    startNumber: 1,
  };
}

function startFromNewestCachedChapter(chapter) {
  chooseStartPoint("cached", false, {
    url: chapter.url,
    label: chapter.title || `Chapter ${chapter.chapterId}`,
    startNumber: getCachedChapterStartNumber(chapter),
  });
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
  markVolumeBoundarySuggestionsStale();
}

function renderStoryState() {
  const hasStory = Boolean(state.seriesId || state.startUrl || state.startBySeriesIndex);
  $("emptyStateCard").hidden = hasStory;
  $("storyCard").hidden = !hasStory;
  $("panelTabs").hidden = !hasStory;
  $("actionCard").hidden = !hasStory;
  // Without a story only Options (settings and the updater) makes sense, and it needs no tab strip.
  showTab(hasStory ? activeTab : "tabOptions", { remember: hasStory });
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

/** Clear cache selections, filters, and split edits that belonged to the previous story. */
function clearStoryScopedInputs() {
  selectedCacheChapterIds.clear();
  $("cacheChapterFilterInput").value = "";
  $("skipChapterFilterInput").value = "";
  $("volumeBreaksInput").value = "";
  $("volumeBoundaryPreview").textContent = "";
}

function syncGrabPresetControls(activePreset = null) {
  $("totalToGrabInput").disabled = Boolean(state.grabAllRemaining);
  document.querySelectorAll("[data-grab]").forEach((chip) => {
    chip.classList.toggle("active", activePreset !== null && chip.getAttribute("data-grab") === activePreset);
  });
}

function formatTocEntryLabel(entry) {
  return `#${entry.index} — ${entry.title}`;
}

function chooseTocEntry(entry) {
  chooseStartPoint(null, false, {
    url: entry.url,
    label: formatTocEntryLabel(entry),
    startNumber: entry.index,
  });
}

function showTocPickerIfLoaded(filterText = $("tocFilterInput").value) {
  if (!Array.isArray(state.tocEntries) || state.tocEntries.length === 0) return;
  $("tocPickerWrap").hidden = false;
  renderTocDropdown(filterText);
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
    clearStoryScopedInputs();
    state.skippedChapterUrls = new Set();
    $("tocPickerWrap").hidden = true;
  }
  for (const key of RUN_STATE_KEYS) {
    if (Object.hasOwn(runState, key)) state[key] = runState[key];
  }
  $("startNumberInput").value = context.startNumber || 1;
  if (context.totalToGrab) $("totalToGrabInput").value = context.totalToGrab;
  syncGrabPresetControls(state.grabAllRemaining ? "all" : String(context.totalToGrab || 100));
  if (context.chunkSize) $("chunkSizeInput").value = context.chunkSize;
  if (Array.isArray(context.manualBreaks)) {
    $("volumeBreaksInput").value = context.manualBreaks.join(", ");
    $("volumeBoundaryPreview").textContent = context.manualBreaks.length
      ? "Restored split positions for the active run."
      : "Automatic title-aware splitting is active for this run.";
  }
  if (Array.isArray(context.skipUrls)) {
    state.skippedChapterUrls = new Set(context.skipUrls);
  }
  renderSkippedChapterList();
  if (Number.isFinite(context.delaySeconds)) $("delaySecondsInput").value = context.delaySeconds;
  if (context.options) applyEpubOptions(context.options);
  $("startChapterLabel").textContent = state.startLabel || state.startUrl || "—";
  renderStoryState();
  showTocPickerIfLoaded();
  const applyOverrides = () => {
    if (context.titleOverride) $("titleInput").value = context.titleOverride;
    if (context.authorOverride) $("authorInput").value = context.authorOverride;
  };
  applyOverrides();
  if (seriesChanged) {
    const seriesId = runState.seriesId;
    hydrateFromCachedSeries(seriesId).then((hydrated) => {
      if (!hydrated || state.seriesId !== seriesId) return;
      showTocPickerIfLoaded();
      renderStoryState();
      applyOverrides();
    }).catch(() => {});
  }
}

function filterTocEntries(filterText) {
  const needle = filterText.trim().toLowerCase();
  return state.tocEntries.filter((entry) =>
    !needle || String(entry.title || "").toLowerCase().includes(needle) || String(entry.index).includes(needle)
  );
}

function renderTocDropdown(filterText = "", { selectFallback = true } = {}) {
  const select = $("tocStartSelect");
  select.innerHTML = "";
  const filtered = filterTocEntries(filterText);
  // Also covers a start typed as a chapter number before the titles were loaded.
  const startIndex = getGrabStartIndex();

  for (const entry of filtered) {
    const opt = document.createElement("option");
    opt.value = String(entry.index - 1);
    opt.textContent = formatTocEntryLabel(entry);
    if (entry.index - 1 === startIndex) {
      opt.selected = true;
    }
    select.appendChild(opt);
  }

  if (selectFallback && filtered.length > 0 && !filtered.some((e) => e.index - 1 === startIndex)) {
    const firstMatch = filtered[0];
    select.value = String(firstMatch.index - 1);
    chooseTocEntry(firstMatch);
  }
}

async function loadSavedSkipSelections() {
  try {
    const stored = await chrome.storage.local.get(null);
    // Entries already updated by a storage change or a local edit are newer than this snapshot.
    for (const [key, urls] of Object.entries(stored || {})) rememberSkipSelection(key, urls, { overwrite: false });
  } catch (err) {
    showBanner(`Could not load skipped chapter selections: ${err.message}`, "error");
  }
}

/** The series a storage key holds skips for, or null for any other key. */
function skipSelectionSeriesId(key) {
  return key.startsWith(`${SKIPPED_CHAPTERS_STORAGE_KEY}:`)
    ? decodeURIComponent(key.slice(SKIPPED_CHAPTERS_STORAGE_KEY.length + 1))
    : null;
}

function rememberSkipSelection(key, urls, { overwrite = true } = {}) {
  const seriesId = skipSelectionSeriesId(key);
  if (seriesId === null) return false;
  if (overwrite || !savedSkipSelections.has(seriesId)) {
    savedSkipSelections.set(seriesId, Array.isArray(urls) ? urls : []);
  }
  return seriesId;
}

// This panel's own writes come back as storage notifications. An older echo must not replace a
// newer local selection, so each write is remembered until its notification arrives.
const pendingSkipEchoes = [];
const skipEchoSignature = (seriesId, urls) => `${seriesId}\n${JSON.stringify(urls)}`;

// Another panel may change the open story's skip selection.
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") return;
  for (const [key, { newValue }] of Object.entries(changes)) {
    const changedSeriesId = skipSelectionSeriesId(key);
    if (changedSeriesId === null) continue;
    const echo = pendingSkipEchoes.indexOf(skipEchoSignature(changedSeriesId, newValue));
    if (echo >= 0) {
      pendingSkipEchoes.splice(echo, 1);
      continue;
    }
    const seriesId = rememberSkipSelection(key, newValue);
    if (seriesId === state.seriesId) {
      applySavedSkipSelection();
      renderSkippedChapterList();
    }
  }
});

/** Show the saved skip selection for the open story. Returns false when none is saved. */
function applySavedSkipSelection() {
  const saved = savedSkipSelections.get(state.seriesId);
  if (!saved) return false;
  state.skippedChapterUrls = new Set(saved);
  return true;
}

function resetSkippedChapterSelectionForStoryChange(previousSeriesId) {
  if (previousSeriesId === state.seriesId) return;
  state.skippedChapterUrls = new Set(savedSkipSelections.get(state.seriesId) || []);
  renderSkippedChapterList();
}

async function saveSkippedChapterUrls() {
  const seriesId = state.seriesId;
  if (!seriesId) return;
  const urls = [...state.skippedChapterUrls];
  savedSkipSelections.set(seriesId, urls);
  const signature = skipEchoSignature(seriesId, urls);
  pendingSkipEchoes.push(signature);
  try {
    await chrome.storage.local.set({ [skippedChapterStorageKey(seriesId)]: urls });
  } catch (err) {
    const failed = pendingSkipEchoes.indexOf(signature);
    if (failed >= 0) pendingSkipEchoes.splice(failed, 1);
    showBanner(`Could not save skipped chapter selections: ${err.message}`, "error");
  }
}

function renderSkippedChapterList() {
  const list = $("skipChapterList");
  const focusedUrl = document.activeElement?.dataset?.chapterUrl;
  let refocus = null;
  list.replaceChildren();
  $("skipChapterSelectionSummary").textContent = `${state.skippedChapterUrls.size} skipped`;
  updateVolumePreviewHint();
  if (state.tocEntries.length === 0) {
    const empty = document.createElement("p");
    empty.className = "muted-xs";
    empty.textContent = "Load the full chapter list (or use Find announcements) to choose chapters to skip.";
    list.appendChild(empty);
    return;
  }

  const filtered = filterTocEntries($("skipChapterFilterInput").value);
  const volumeStarts = getVolumeStartsByUrl();
  for (const entry of filtered) {
    if (volumeStarts.has(entry.url)) {
      const marker = document.createElement("div");
      marker.className = "skip-split-marker";
      marker.textContent = `EPUB ${volumeStarts.get(entry.url)} starts here`;
      list.appendChild(marker);
    }
    const row = document.createElement("label");
    row.className = "cache-chapter-row";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = state.skippedChapterUrls.has(entry.url);
    checkbox.dataset.chapterUrl = entry.url;
    if (entry.url === focusedUrl) refocus = checkbox;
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
  // Rebuilding the rows drops keyboard focus, so put it back on the same chapter.
  refocus?.focus();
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
  const previousSeriesId = state.seriesId;
  const info = classifyScribbleUrl(url);
  if (info.kind === "other") {
    showBanner("Open a Scribble Hub series or chapter page first.", "error");
    return;
  }

  showBanner("");
  state.activeTabId = tabId;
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
    await cache.saveSeries(getSeriesMetadataSnapshot());
    if (!isCurrentIdleInspection(generation)) return;
    const newestCachedChapter = state.newestCachedChapter;

    showTocPickerIfLoaded("");

    if (newestCachedChapter) {
      startFromNewestCachedChapter(newestCachedChapter);
    } else {
      chooseStartPoint("first", true, firstChapterStart(state.firstChapterUrl || null));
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
    clearStoryScopedInputs();
  }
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

async function requestBackgroundDownload(url, filename, saveAs) {
  return (await request({ type: "DOWNLOAD", url, filename, saveAs }))?.downloadId;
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
  // No runner answers when none is open, and then it holds no volumes either.
  runnerVolumeClear = chrome.runtime.sendMessage({ type: "RUNNER_CLEAR_VOLUMES" }).catch(() => {});
}

/** The story's cover image, when covers are on and it can be fetched. */
async function maybeFetchCoverBytes(story = state, includeCover = $("optIncludeCover").checked) {
  if (!includeCover || !story.coverUrl) return null;
  try {
    return await fetcher.fetchBinary(story.coverUrl, {
      referer: story.seriesUrl || "https://www.scribblehub.com/",
    });
  } catch {
    return null;
  }
}

async function emitVolume(volumeDescriptor, coverAsset, { story, config }) {
  const epubBytes = await buildVolumeEpub(volumeDescriptor, {
    state: story,
    config,
    cover: coverAsset,
    buildEpub: buildEpubBytes,
  });
  if (!epubBytes) return false;
  await triggerBrowserDownload(epubBytes, volumeDescriptor.filename);
  return true;
}

function buildBackgroundRunConfig(manualBreaks = getManualVolumeBreaks(getSelectionLimit()) || []) {
  const { title: enteredTitle, author: enteredAuthor } = readMetadataInputs();
  return {
    state: Object.fromEntries(RUN_STATE_KEYS.map((key) => [key, state[key]])),
    titleOverride: enteredTitle && enteredTitle !== state.title ? enteredTitle : "",
    authorOverride: enteredAuthor && enteredAuthor !== state.author ? enteredAuthor : "",
    startNumber: getStartNumber(),
    totalToGrab: getTotalToGrab(),
    chunkSize: getChunkSize(),
    skipUrls: [...state.skippedChapterUrls],
    manualBreaks,
    delaySeconds: getDelaySeconds(),
    options: readEpubOptions(),
  };
}

async function launchBackgroundRun() {
  if (activeLaunch || !canStartBackgroundRun(state.running, updateInProgress)) return;
  if (!state.startUrl && !(state.mode === "series" && state.seriesUrl)) {
    showBanner("Choose a starting chapter first (or click Load Full Chapter List).", "error");
    return;
  }
  const manualBreaks = getManualVolumeBreaks(getSelectionLimit());
  if (manualBreaks === null) return;
  // The run uses the settings as they are now; later edits apply to the next run.
  const config = JSON.parse(JSON.stringify(buildBackgroundRunConfig(manualBreaks)));
  const launch = { cancelled: false };
  const statusesBefore = runnerStatusCount;
  activeLaunch = launch;
  syncUpdateButtonDisabledState();
  $("stopRunBtn").hidden = false;
  showBanner("Starting background download…", "info");
  try {
    await Promise.all([savePrefs(), runnerVolumeClear]);
    if (launch.cancelled) {
      showBanner("Background start cancelled.", "info");
      return;
    }
    const result = await request({ type: "START_RUN", config });
    if (result?.cancelled) showBanner("Background start cancelled.", "info");
    // A status broadcast during the request is newer than the reply that carries the first one.
    else if (result?.status && runnerStatusCount === statusesBefore) applyRemoteRunStatus(result.status);
  } catch (err) {
    showBanner(err.message, "error");
  } finally {
    if (activeLaunch === launch) activeLaunch = null;
    if (!state.running) $("stopRunBtn").hidden = true;
    syncUpdateButtonDisabledState();
  }
}

/**
 * Load the full chapter list. The Load button also moves the start to chapter 1; discovery
 * actions pass keepStartPoint so loading titles does not change the chosen start.
 * Resolves true once the list is loaded.
 */
async function handleLoadFullToc({ keepStartPoint = false } = {}) {
  if (!canStartBackgroundRun(state.running, updateInProgress) || !state.seriesUrl) return false;
  return (await withOperationLock(async () => {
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
      renderTocDropdown($("tocFilterInput").value, { selectFallback: !keepStartPoint });
      renderSkippedChapterList();
      if (entries.length > 0 && !keepStartPoint) {
        setStartPoint({
          url: entries[0].url,
          label: formatTocEntryLabel(entries[0]),
          startNumber: 1,
        });
      }
      renderStoryState();
      showBanner(`Loaded ${entries.length} chapters sorted Oldest → Newest.`, "success");
      return true;
    } catch (err) {
      if (err?.name === "AbortError") {
        showBanner("TOC loading stopped.", "info");
      } else {
        showBanner(`TOC load failed: ${err.message}`, "error");
      }
      return false;
    } finally {
      $("etaText").hidden = true;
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
    }
  }, { clearHeaders: true })) ?? false;
}

async function handleRepackCached() {
  if (!state.seriesId || !canStartBackgroundRun(state.running, updateInProgress)) return;
  const selectionLimit = getSelectionLimit();
  const breaks = getManualVolumeBreaks(selectionLimit);
  if (breaks == null) return;
  // Re-pack with the story and settings as they are now, even if they change while it works.
  const story = { ...state, tocEntries: [...state.tocEntries] };
  // A start typed as a chapter number has no URL until it is resolved against the loaded list.
  story.startUrl = story.tocEntries[getGrabStartIndex()]?.url ?? state.startUrl;
  const skippedUrls = [...state.skippedChapterUrls];
  const chunkSize = getChunkSize();
  const seriesTitle = readMetadataInputs().title || state.title || "Series";
  const epubConfig = { ...metadataOverrides(), options: readEpubOptions() };

  // The cover fetch rewrites the shared request-header rule, so re-packing takes the same lock
  // as a run, a chapter-list load, and an update.
  await withOperationLock(
    () => repackCachedChapters({ story, selectionLimit, breaks, skippedUrls, chunkSize, seriesTitle, epubConfig }),
    { clearHeaders: true }
  );
}

async function repackCachedChapters({ story, selectionLimit, breaks, skippedUrls, chunkSize, seriesTitle, epubConfig }) {
  const { seriesId, tocEntries } = story;
  const cachedChapters = await cache.getChaptersForSeries(seriesId);
  if (cachedChapters.length === 0) {
    showBanner("No cached chapters found for this series yet.", "error");
    return;
  }

  // Order cached chapters chronologically: prefer TOC order if loaded, else chapterId ascending
  let ordered = [];
  if (tocEntries.length > 0) {
    const byUrl = new Map(cachedChapters.map((c) => [c.url, c]));
    ordered = tocEntries.map((e) => byUrl.get(e.url)).filter(Boolean);
  }
  if (ordered.length < cachedChapters.length) {
    ordered = [...cachedChapters].sort(compareCachedChapterOrder);
  }
  const isSkipped = createChapterSkipMatcher(tocEntries, skippedUrls, seriesId);
  ordered = ordered.map((chapter) => ({ ...chapter, omitFromEpub: isSkipped(chapter) }));
  const skippedCount = ordered.filter((chapter) => chapter.omitFromEpub).length;

  const manualBreaks = mapManualBreaksToCachedChapters(ordered, {
    breaks, tocEntries, startUrl: story.startUrl, selectionLimit, seriesId,
  });
  if (manualBreaks == null) return;
  const firstNum = extractChapterNumberFromTitle(ordered[0]?.title) || 1;
  const volumes = chunkChaptersIntoVolumes(ordered, {
    chunkSize,
    startNumber: firstNum,
    seriesTitle,
    manualBreaks,
  });

  const coverAsset = await maybeFetchCoverBytes(story, epubConfig.options.includeCover);
  let emittedVolumes = 0;
  for (const vol of volumes) {
    if (await emitVolume(vol, coverAsset, { story, config: epubConfig })) emittedVolumes += 1;
  }
  showBanner(
    `Re-packed ${ordered.length - skippedCount} chapter(s) into ${emittedVolumes} EPUB volume(s); ${skippedCount} selected chapter(s) skipped.`,
    "success"
  );
}

// Wire Event Listeners
$("detectTabBtn").addEventListener("click", () => detectActiveTab({ silentIfNonScribble: false }));

$("updateExtBtn").addEventListener("click", async (event) => {
  if (!canStartBackgroundRun(state.running, updateInProgress)) return;
  const btn = $("updateExtBtn");
  await withOperationLock(async ({ keepLock }) => {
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
      keepLock();
    } catch (err) {
      if (err?.name !== "AbortError") {
        showBanner(`Update failed: ${err.message}`, "error");
      }
    }
  });
});

$("loadManualUrlBtn").addEventListener("click", async () => {
  if (!canStartBackgroundRun(state.running, updateInProgress)) return;
  const url = $("manualUrlInput").value.trim();
  const info = classifyScribbleUrl(url);
  if (info.kind === "other") {
    showBanner("Please enter a valid scribblehub.com series or chapter URL.", "error");
    return;
  }
  await withOperationLock(async () => {
    try {
      showBanner("Loading page…", "info");
      const doc = await fetcher.fetchDocument(info.canonicalUrl, { skipRateLimit: true });
      await applyParsedDocument(doc, info.canonicalUrl, null, null);
    } catch (err) {
      showBanner(`Failed to load URL: ${err.message}`, "error");
    } finally {
      $("etaText").hidden = true;
    }
  }, { clearHeaders: true });
});

$("useFirstChBtn").addEventListener("click", () => {
  chooseStartPoint("first", true, firstChapterStart(state.firstChapterUrl || state.tocEntries[0]?.url || null));
});

$("useContinueChBtn").addEventListener("click", () => {
  if (!state.continueChapterUrl) return;
  chooseStartPoint("continue", false, {
    url: state.continueChapterUrl,
    label: state.continueChapterLabel || "Continue Reading",
  });
});

$("useCachedChBtn").addEventListener("click", () => {
  if (state.newestCachedChapter) startFromNewestCachedChapter(state.newestCachedChapter);
});

$("loadFullTocBtn").addEventListener("click", () => handleLoadFullToc());
$("discoverVolumeBoundariesBtn").addEventListener("click", autoDiscoverVolumeBoundaries);
$("volumeBreaksInput").addEventListener("input", () => {
  $("volumeBoundaryPreview").textContent = describeEditedSplits();
  renderSkippedChapterList();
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
  // Skipping a volume's opening chapters moves or removes its EPUB marker.
  renderSkippedChapterList();
  await saveSkippedChapterUrls();
});

$("findAnnouncementChaptersBtn").addEventListener("click", async () => {
  if (!state.tocEntries.length && !(await ensureTocLoaded())) return;
  const matches = state.tocEntries.filter((entry) => /\bannouncements?\b/i.test(entry.title));
  for (const entry of matches) state.skippedChapterUrls.add(entry.url);
  renderSkippedChapterList();
  await saveSkippedChapterUrls();
  showBanner(matches.length
    ? `Selected ${matches.length} announcement chapter(s) to skip. Review the list before downloading.`
    : "No announcement chapters found in the loaded chapter list.", matches.length ? "success" : "info");
});

$("clearSkippedChaptersBtn").addEventListener("click", async () => {
  state.skippedChapterUrls.clear();
  renderSkippedChapterList();
  await saveSkippedChapterUrls();
});

$("tocStartSelect").addEventListener("change", (e) => {
  const entry = state.tocEntries[parseInt(e.target.value, 10)];
  if (entry) chooseTocEntry(entry);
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
  chooseStartPoint(null, false, {
    url: info.canonicalUrl,
    label: `Custom chapter (${info.chapterId})`,
  });
  $("customStartUrlWrap").hidden = true;
});

for (const chip of document.querySelectorAll("[data-grab]")) {
  chip.addEventListener("click", () => {
    const val = chip.getAttribute("data-grab");
    state.grabAllRemaining = val === "all";
    if (!state.grabAllRemaining) $("totalToGrabInput").value = val;
    syncGrabPresetControls(val);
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
      syncGrabPresetControls(null);
    }
    if (id === "startNumberInput" && state.mode === "series") {
      state.startBySeriesIndex = true;
      setActiveStartMode(null);
      const targetNum = getStartNumber();
      if (targetNum === 1 && state.firstChapterUrl) {
        state.startLabel = "Chapter 1 (First Chapter)";
        state.startUrl = state.firstChapterUrl;
      } else if (state.tocEntries.length >= targetNum) {
        const picked = state.tocEntries[targetNum - 1];
        state.startLabel = formatTocEntryLabel(picked);
        state.startUrl = picked.url;
      } else {
        state.startLabel = `Chapter #${targetNum} (resolved from TOC on start)`;
        state.startUrl = null;
      }
      $("startChapterLabel").textContent = state.startLabel;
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
  if (activeLaunch) activeLaunch.cancelled = true;
  if (state.abortController) state.abortController.abort();
  if (!state.abortController || runnerStatus?.running) {
    chrome.runtime.sendMessage({ type: "STOP_RUN" }).catch((err) => showBanner(`Could not stop the download: ${err.message}`, "error"));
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
  await refreshCacheAfterClear();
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

// Theme: "system" follows the OS (the CSS media query); light/dark override it.
const THEME_CHOICES = ["light", "system", "dark"];

function applyTheme(choice) {
  const theme = THEME_CHOICES.includes(choice) ? choice : "system";
  if (theme === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  for (const button of document.querySelectorAll("[data-theme-choice]")) {
    button.setAttribute("aria-pressed", String(button.dataset.themeChoice === theme));
  }
}

for (const button of document.querySelectorAll("[data-theme-choice]")) {
  button.addEventListener("click", async () => {
    applyTheme(button.dataset.themeChoice);
    try {
      await chrome.storage.local.set({ theme: button.dataset.themeChoice });
    } catch {
      // Non-fatal: the choice just will not persist
    }
  });
}

// Boot
$("extVersionLabel").textContent = `v${chrome.runtime.getManifest().version}`;
await Promise.all([loadPrefs(), loadSavedSkipSelections()]);
// A run's status can restore its context before the saved selections have loaded.
if (!runnerStatus?.running && applySavedSkipSelection()) renderSkippedChapterList();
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
