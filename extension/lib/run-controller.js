import { ChapterCache } from "./cache.js";
import {
  buildEpubBytes,
  chunkChaptersIntoVolumes,
  getVolumeBoundaryWindow,
  normaliseManualBreaks,
  sanitizeFilename,
} from "./epub.js";
import {
  ChallengeBlockedError,
  ScribbleFetcher,
  classifyScribbleUrl,
  parseChapterDocument,
  parseSeriesDocument,
} from "./scribblehub.js";

/** Most chapters a single "all remaining" run or selection may cover. */
export const MAX_CHAPTERS_PER_RUN = 5000;

export function formatDuration(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  return minutes >= 10 || remainder === 0
    ? `${minutes}m`
    : `${minutes}m ${String(remainder).padStart(2, "0")}s`;
}

export function resolveEpubMetadata(state, config) {
  return {
    seriesTitle: config.titleOverride || state.title || "Untitled Series",
    author: config.authorOverride || state.author || "Unknown Author",
  };
}

export function toCleanerOptions(options = {}) {
  return {
    removeAuthorNotes: options.removeAuthorNotes,
    cleanDividersForTts: options.cleanDividers,
    flattenTablesForTts: options.flattenTables,
    dedupeTitleHeading: true,
    unwrapSpoilers: true,
  };
}

/**
 * Match chapters selected for omission. A cached chapter URL can differ from its
 * TOC URL, so selected TOC entries are also matched by series and chapter ID.
 */
export function createChapterSkipMatcher(tocEntries = [], skipUrls = [], seriesId = "") {
  const urls = new Set(skipUrls);
  const chapterKey = (chapter) => `${chapter.seriesId || seriesId}:${chapter.chapterId}`;
  const ids = new Set(tocEntries.filter((entry) => urls.has(entry.url) && entry.chapterId).map(chapterKey));
  return (chapter, ...alternateUrls) => urls.has(chapter.url) ||
    alternateUrls.some((url) => urls.has(url)) ||
    Boolean(chapter.chapterId && ids.has(chapterKey(chapter)));
}

/** Build one volume's EPUB bytes, or return null when every chapter is omitted. */
export async function buildVolumeEpub(volume, { state, config, cover, buildEpub = buildEpubBytes }) {
  const includedChapters = volume.chapters.filter((chapter) => !chapter.omitFromEpub);
  if (includedChapters.length === 0) return null;
  const metadata = resolveEpubMetadata(state, config);
  return buildEpub({
    title: volume.bookTitle,
    seriesTitle: metadata.seriesTitle,
    volumeIndex: volume.volumeIndex,
    author: metadata.author,
    description: state.description,
    genres: state.genres || [],
    language: "en",
    cover,
    chapters: includedChapters,
    cleanerOptions: toCleanerOptions(config.options),
  });
}

export async function runDownloadJob(config, {
  signal,
  onStatus = () => {},
  onVolume = async () => {},
  dependencies = {},
} = {}) {
  const Cache = dependencies.ChapterCache || ChapterCache;
  const Fetcher = dependencies.ScribbleFetcher || ScribbleFetcher;
  const buildEpub = dependencies.buildEpubBytes || buildEpubBytes;
  const chunkChapters = dependencies.chunkChaptersIntoVolumes || chunkChaptersIntoVolumes;
  const parseSeries = dependencies.parseSeriesDocument || parseSeriesDocument;
  const parseChapter = dependencies.parseChapterDocument || parseChapterDocument;
  const classifyUrl = dependencies.classifyScribbleUrl || classifyScribbleUrl;
  const cleanFilename = dependencies.sanitizeFilename || sanitizeFilename;
  const ChallengeError = dependencies.ChallengeBlockedError || ChallengeBlockedError;
  const state = { ...config.state };
  const options = config.options;
  const chunkSize = Math.max(1, Number(config.chunkSize) || 100);
  const manualBreaks = normaliseManualBreaks(config.manualBreaks || []);
  const startNumber = Math.max(1, Number(config.startNumber) || 1);
  const maxChapters = state.grabAllRemaining
    ? MAX_CHAPTERS_PER_RUN
    : Math.max(1, Number(config.totalToGrab) || 100);
  const cache = new Cache();
  let etaTracker = null;
  const publish = (status) => onStatus(status);
  const fetcher = new Fetcher({
    delayMs: Math.max(2, Number(config.delaySeconds) || 7.5) * 1000,
    onWaitTick: (ms) => {
      if (!etaTracker) return;
      if (ms > etaTracker.waitTotalMs) etaTracker.waitTotalMs = ms;
      const elapsed = Math.max(0, etaTracker.waitTotalMs - ms);
      const remaining = etaTracker.knownTotal == null
        ? null
        : Math.max(0, etaTracker.knownTotal * etaTracker.avgStepMs - etaTracker.doneCount * etaTracker.avgStepMs - elapsed);
      publish({ wait: `${(ms / 1000).toFixed(1)}s`, waitVisible: ms > 0, eta: remaining == null ? "" : etaText(etaTracker, remaining) });
    },
  });

  const reportProgress = (done, total, detail, banner) => {
    const denominator = typeof total === "number" && total > 0 ? total : Math.max(done, 1);
    publish({
      countText: `${done} / ${total}`,
      detail,
      progressPercent: Math.min(100, Math.round((done / denominator) * 100)),
      ...(etaTracker?.knownTotal != null
        ? { eta: done < etaTracker.knownTotal ? etaText(etaTracker, Math.max(0, (etaTracker.knownTotal - done) * etaTracker.avgStepMs)) : "" }
        : {}),
      ...(banner !== undefined ? { banner, bannerKind: "info" } : {}),
    });
  };

  const isFatalOptionalFetchError = (error) =>
    error instanceof ChallengeError || error?.name === "AbortError" || signal?.aborted;

  const fetchMetadata = async () => {
    const hasKnownAuthor = Boolean(state.author && state.author !== "Unknown Author");
    if (!state.seriesUrl || (state.title && hasKnownAuthor && (!options.includeCover || state.coverUrl))) return;
    try {
      const doc = await fetcher.fetchDocument(state.seriesUrl, { referer: state.startUrl || "https://www.scribblehub.com/", signal });
      const meta = parseSeries(doc, state.seriesUrl);
      if (!state.title && meta.title) state.title = meta.title;
      if ((!state.author || state.author === "Unknown Author") && meta.author) state.author = meta.author;
      if (!state.coverUrl && meta.coverUrl) state.coverUrl = meta.coverUrl;
      if (!state.description && meta.description) state.description = meta.description;
      if (!state.genres?.length && meta.genres.length) state.genres = meta.genres;
      if (!state.totalChapters && meta.totalChapters) state.totalChapters = meta.totalChapters;
      await cache.saveSeries({
        seriesId: state.seriesId, seriesUrl: state.seriesUrl, title: state.title,
        author: state.author, coverUrl: state.coverUrl, description: state.description,
        genres: state.genres, totalChapters: state.totalChapters,
      });
    } catch (error) {
      // A challenge or Stop must not be mistaken for an optional metadata failure.
      if (isFatalOptionalFetchError(error)) throw error;
    }
  };

  const getCover = async () => {
    if (!options.includeCover || !state.coverUrl) return null;
    try {
      return await fetcher.fetchBinary(state.coverUrl, { referer: state.seriesUrl || "https://www.scribblehub.com/", signal });
    } catch (error) {
      if (isFatalOptionalFetchError(error)) throw error;
      return null;
    }
  };

  const emitVolume = async (volume) => {
    const bytes = await buildVolumeEpub(volume, { state, config, cover, buildEpub });
    if (!bytes) return false;
    const filename = `${cleanFilename(volume.filename.replace(/\.epub$/i, ""))}.epub`;
    try {
      await onVolume(bytes, filename);
    } catch (error) {
      volumeDeliveryFailed = true;
      throw error;
    }
    return true;
  };

  // Pack the first volume from the collected chapters; manual split positions are
  // relative to the whole run, so shift them past chapters already flushed.
  const flushVolume = async (progressTotal) => {
    const [volume] = chunkChapters(collected, {
      chunkSize,
      startNumber: startNumber + flushedCount,
      seriesTitle: config.titleOverride || state.title || "Series",
      manualBreaks: manualBreaks
        .filter((breakAfter) => breakAfter > flushedCount)
        .map((breakAfter) => breakAfter - flushedCount),
    });
    volume.volumeIndex = volumeCount + 1;
    if (progressTotal !== undefined) reportProgress(collectedCount, progressTotal, `Packing ${volume.filename}…`);
    if (await emitVolume(volume)) volumeCount += 1;
    collected.splice(0, volume.chapters.length);
    flushedCount += volume.chapters.length;
  };

  let collected = [];
  let collectedCount = 0;
  let flushedCount = 0;
  let volumeCount = 0;
  let omittedCount = 0;
  let cover = null;
  let volumeDeliveryFailed = false;
  const isSkipped = createChapterSkipMatcher(state.tocEntries || [], config.skipUrls || [], state.seriesId);
  try {
    reportProgress(0, state.grabAllRemaining ? "All" : maxChapters, "Checking series metadata…");
    await fetchMetadata();
    cover = await getCover();

    const toc = state.tocEntries || [];
    const hasCompleteToc = Number.isInteger(state.totalChapters)
      && state.totalChapters > 0
      && toc.length >= state.totalChapters;
    let effectiveStartUrl = state.startUrl;
    if (state.mode === "series" && state.startBySeriesIndex) {
      if (hasCompleteToc && toc.length >= startNumber) {
        effectiveStartUrl = toc[startNumber - 1].url;
      } else {
        reportProgress(0, state.grabAllRemaining ? "All" : maxChapters, `Locating Chapter #${startNumber} in Series TOC…`);
        const resolved = await fetcher.resolveSeriesChapterByIndex({
          seriesUrl: state.seriesUrl,
          totalChapters: state.totalChapters,
          targetIndex: startNumber,
          signal,
        });
        effectiveStartUrl = resolved.url;
      }
    }
    if (!effectiveStartUrl) throw new Error("Could not resolve starting chapter URL.");

    const tocStartIndex = toc.findIndex((entry) => entry.url === effectiveStartUrl);
    const plannedTocSlice = hasCompleteToc && tocStartIndex >= 0
      ? toc.slice(tocStartIndex, tocStartIndex + maxChapters)
      : null;
    const targetTotal = state.grabAllRemaining
      ? state.totalChapters ? Math.max(1, state.totalChapters - startNumber + 1) : "All"
      : maxChapters;
    const cachedNextByUrl = !plannedTocSlice && state.seriesId
      ? await cache.getNextUrlMapForSeries(state.seriesId)
      : new Map();
    const baseline = fetcher.delayMs + 650;
    let networkCount = 0;
    let networkElapsed = 0;
    etaTracker = {
      doneCount: 0,
      knownTotal: typeof targetTotal === "number" ? targetTotal : null,
      flushedCount: 0,
      chunkSize,
      avgStepMs: baseline,
      waitTotalMs: 0,
    };

    let currentUrl = effectiveStartUrl;
    let refererUrl = state.seriesUrl || "https://www.scribblehub.com/";
    for (let step = 0; step < maxChapters && currentUrl; step += 1) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const targetUrl = plannedTocSlice?.[step]?.url || currentUrl;
      if (!targetUrl) break;
      let chapter = await cache.getChapterByUrl(targetUrl);
      if (!chapter) {
        const info = classifyUrl(targetUrl);
        if (info.kind === "chapter") chapter = await cache.getChapterById(info.seriesId, info.chapterId);
      }
      const cachedNextUrl = cachedNextByUrl.get(targetUrl) || null;
      const hasPlannedNextUrl = Boolean(plannedTocSlice?.[step + 1]?.url);
      const needsNextRefresh = chapter && !chapter.nextUrl && !cachedNextUrl && !hasPlannedNextUrl && step + 1 < maxChapters;
      const fromCache = Boolean(chapter?.rawContentHtml && !needsNextRefresh);
      if (!fromCache) {
        etaTracker.waitTotalMs = 0;
        const startedAt = Date.now();
        reportProgress(collectedCount, targetTotal, `Fetching chapter ${startNumber + step}…`);
        const doc = await fetcher.fetchDocument(targetUrl, { referer: refererUrl, signal });
        const elapsed = Date.now() - startedAt;
        if (networkCount > 0 || elapsed >= fetcher.delayMs * 0.7) {
          networkElapsed += elapsed;
          networkCount += 1;
          etaTracker.avgStepMs = Math.round(0.3 * baseline + 0.7 * (networkElapsed / networkCount));
        } else networkCount += 1;
        chapter = parseChapter(doc, targetUrl);
        if (!chapter.seriesId && state.seriesId) chapter.seriesId = state.seriesId;
        if (!state.seriesId && chapter.seriesId) state.seriesId = chapter.seriesId;
        if (!state.title && chapter.seriesTitle) state.title = chapter.seriesTitle;
        chapter = await cache.saveChapter(chapter);
      }
      refererUrl = targetUrl;
      const omitFromEpub = isSkipped(chapter, targetUrl);
      collected.push({ ...chapter, omitFromEpub });
      if (omitFromEpub) omittedCount += 1;
      collectedCount += 1;
      etaTracker.doneCount = collectedCount;
      etaTracker.waitTotalMs = 0;
      reportProgress(collectedCount, targetTotal, `${fromCache ? "⚡ Cached" : "🌐 Fetched"}: ${chapter.title}`);

      // Flush when the next edited split is reached. Without one pending, flush once enough
      // chapters are held to choose a title-aware split. A split past the end of a known chapter
      // list can never be reached, so it must not hold back automatic splitting. A split exactly
      // at the end is kept: like the chunker, it makes everything before it one volume.
      const nextManualBreak = manualBreaks.find((breakAfter) => breakAfter > flushedCount &&
        (!plannedTocSlice || breakAfter <= plannedTocSlice.length));
      const manualBreakReached = nextManualBreak === flushedCount + collected.length;
      const hasTitleLookahead = nextManualBreak === undefined &&
        collected.length > chunkSize + getVolumeBoundaryWindow(chunkSize);
      if (manualBreakReached || hasTitleLookahead) {
        await flushVolume(targetTotal);
        etaTracker.flushedCount = flushedCount;
      }
      currentUrl = plannedTocSlice?.[step + 1]?.url || chapter.nextUrl || cachedNextUrl || null;
    }

    while (collected.length) await flushVolume(collectedCount);
    const packedCount = collectedCount - omittedCount;
    const completionMessage = packedCount > 0
      ? `Done! Packed ${packedCount} chapter(s) oldest-to-newest into ${volumeCount} EPUB volume(s); ${omittedCount} selected chapter(s) skipped.`
      : `Finished and cached ${collectedCount} chapter(s); all ${omittedCount} selected chapter(s) were skipped, so no EPUB was created.`;
    reportProgress(collectedCount, collectedCount, `Finished ${collectedCount} chapter(s).`, completionMessage);
    return { collectedCount, packedCount, omittedCount, volumeCount };
  } catch (error) {
    if (error?.name !== "AbortError" && !volumeDeliveryFailed && collected.length) {
      try {
        while (collected.length) await flushVolume();
      } catch { /* Preserve the original failure. */ }
    }
    const message = error?.name === "AbortError"
      ? `Stopped cleanly. ${collectedCount} chapter(s) cached locally.`
      : error instanceof ChallengeError ? error.message : `Error: ${error?.message || error}`;
    publish({ banner: message, bannerKind: error?.name === "AbortError" ? "info" : "error" });
    throw error;
  } finally {
    etaTracker = null;
    await fetcher.clearNavigationHeaders();
  }
}

function etaText(tracker, remainingMs) {
  if (tracker.knownTotal == null) return "";
  const nextVolumeChapters = Math.max(0, Math.min(tracker.knownTotal, tracker.flushedCount + tracker.chunkSize) - tracker.doneCount);
  const nextVolumeMs = nextVolumeChapters * tracker.avgStepMs;
  return tracker.flushedCount + tracker.chunkSize < tracker.knownTotal && nextVolumeChapters > 0
    ? `· ETA ~${formatDuration(remainingMs)} (Next EPUB ~${formatDuration(nextVolumeMs)})`
    : `· ETA ~${formatDuration(remainingMs)}`;
}
