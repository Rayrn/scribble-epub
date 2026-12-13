import { ChapterCache } from "./cache.js";
import {
  buildEpubBytes,
  chunkChaptersIntoVolumes,
  getVolumeBoundaryWindow,
  sanitizeFilename,
} from "./epub.js";
import {
  ChallengeBlockedError,
  ScribbleFetcher,
  classifyScribbleUrl,
  parseChapterDocument,
  parseSeriesDocument,
} from "./scribblehub.js";

function formatDuration(ms) {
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
  const startNumber = Math.max(1, Number(config.startNumber) || 1);
  const maxChapters = state.grabAllRemaining
    ? 5000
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
      if (error instanceof ChallengeError || error?.name === "AbortError" || signal?.aborted) throw error;
    }
  };

  const getCover = async () => {
    if (!options.includeCover || !state.coverUrl) return null;
    try {
      return await fetcher.fetchBinary(state.coverUrl, { referer: state.seriesUrl || "https://www.scribblehub.com/", signal });
    } catch (error) {
      if (error instanceof ChallengeError || error?.name === "AbortError" || signal?.aborted) throw error;
      return null;
    }
  };

  const emitVolume = async (volume, cover) => {
    const includedChapters = volume.chapters.filter((chapter) => !chapter.omitFromEpub);
    if (includedChapters.length === 0) return false;
    const metadata = resolveEpubMetadata(state, config);
    const bytes = await buildEpub({
      title: volume.bookTitle,
      seriesTitle: metadata.seriesTitle,
      volumeIndex: volume.volumeIndex,
      author: metadata.author,
      description: state.description,
      genres: state.genres || [],
      language: "en",
      cover,
      chapters: includedChapters,
      cleanerOptions: {
        removeAuthorNotes: options.removeAuthorNotes,
        cleanDividersForTts: options.cleanDividers,
        flattenTablesForTts: options.flattenTables,
        dedupeTitleHeading: true,
        unwrapSpoilers: true,
      },
    });
    const filename = `${cleanFilename(volume.filename.replace(/\.epub$/i, ""))}.epub`;
    try {
      await onVolume(bytes, filename);
    } catch (error) {
      volumeDeliveryFailed = true;
      throw error;
    }
    return true;
  };

  let collected = [];
  let collectedCount = 0;
  let flushedCount = 0;
  let volumeCount = 0;
  let omittedCount = 0;
  let cover = null;
  let volumeDeliveryFailed = false;
  const skipUrls = new Set(config.skipUrls || []);
  const skippedChapterIds = new Set((state.tocEntries || [])
    .filter((entry) => skipUrls.has(entry.url) && entry.chapterId)
    .map((entry) => `${entry.seriesId || state.seriesId}:${entry.chapterId}`));
  try {
    reportProgress(0, state.grabAllRemaining ? "All" : maxChapters, "Checking series metadata…");
    await fetchMetadata();
    cover = await getCover();

    let effectiveStartUrl = state.startUrl;
    if (state.mode === "series" && state.startBySeriesIndex) {
      const hasCompleteToc = state.totalChapters && state.tocEntries?.length >= state.totalChapters;
      if (hasCompleteToc && state.tocEntries.length >= startNumber) {
        effectiveStartUrl = state.tocEntries[startNumber - 1].url;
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

    const toc = state.tocEntries || [];
    const tocStartIndex = toc.findIndex((entry) => entry.url === effectiveStartUrl);
    const hasCompleteToc = Number.isInteger(state.totalChapters)
      && state.totalChapters > 0
      && toc.length >= state.totalChapters;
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
      const omitFromEpub = skipUrls.has(chapter.url) || skipUrls.has(targetUrl) ||
        (chapter.chapterId && skippedChapterIds.has(`${chapter.seriesId || state.seriesId}:${chapter.chapterId}`));
      collected.push({ ...chapter, omitFromEpub });
      if (omitFromEpub) omittedCount += 1;
      collectedCount += 1;
      etaTracker.doneCount = collectedCount;
      etaTracker.waitTotalMs = 0;
      reportProgress(collectedCount, targetTotal, `${fromCache ? "⚡ Cached" : "🌐 Fetched"}: ${chapter.title}`);

      const manualBreaksRemaining = (config.manualBreaks || [])
        .map(Number)
        .filter((breakAfter) => Number.isInteger(breakAfter) && breakAfter > flushedCount)
        .map((breakAfter) => breakAfter - flushedCount);
      const manualBreakReached = manualBreaksRemaining.includes(collected.length);
      const hasTitleLookahead = collected.length > chunkSize + getVolumeBoundaryWindow(chunkSize);
      if (manualBreakReached || hasTitleLookahead) {
        const [volume] = chunkChapters(collected, {
          chunkSize,
          startNumber: startNumber + flushedCount,
          seriesTitle: config.titleOverride || state.title || "Series",
          manualBreaks: manualBreaksRemaining,
        });
        volume.volumeIndex = volumeCount + 1;
        reportProgress(collectedCount, targetTotal, `Packing ${volume.filename}…`);
        if (await emitVolume(volume, cover)) volumeCount += 1;
        collected.splice(0, volume.chapters.length);
        flushedCount += volume.chapters.length;
        etaTracker.flushedCount = flushedCount;
      }
      currentUrl = plannedTocSlice?.[step + 1]?.url || chapter.nextUrl || cachedNextUrl || null;
    }

    while (collected.length) {
      const manualBreaksRemaining = (config.manualBreaks || [])
        .map(Number)
        .filter((breakAfter) => Number.isInteger(breakAfter) && breakAfter > flushedCount)
        .map((breakAfter) => breakAfter - flushedCount);
      const [volume] = chunkChapters(collected, {
        chunkSize,
        startNumber: startNumber + flushedCount,
        seriesTitle: config.titleOverride || state.title || "Series",
        manualBreaks: manualBreaksRemaining,
      });
      volume.volumeIndex = volumeCount + 1;
      reportProgress(collectedCount, collectedCount, `Packing ${volume.filename}…`);
      if (await emitVolume(volume, cover)) volumeCount += 1;
      collected.splice(0, volume.chapters.length);
      flushedCount += volume.chapters.length;
    }
    const packedCount = collectedCount - omittedCount;
    const completionMessage = packedCount > 0
      ? `Done! Packed ${packedCount} chapter(s) oldest-to-newest into ${volumeCount} EPUB volume(s); ${omittedCount} selected chapter(s) skipped.`
      : `Finished and cached ${collectedCount} chapter(s); all ${omittedCount} selected chapter(s) were skipped, so no EPUB was created.`;
    reportProgress(collectedCount, collectedCount, `Finished ${collectedCount} chapter(s).`, completionMessage);
    return { collectedCount, packedCount, omittedCount, volumeCount };
  } catch (error) {
    if (error?.name !== "AbortError" && !volumeDeliveryFailed && collected.length) {
      try {
        while (collected.length) {
          const manualBreaksRemaining = (config.manualBreaks || [])
            .map(Number)
            .filter((breakAfter) => Number.isInteger(breakAfter) && breakAfter > flushedCount)
            .map((breakAfter) => breakAfter - flushedCount);
          const [volume] = chunkChapters(collected, {
            chunkSize,
            startNumber: startNumber + flushedCount,
            seriesTitle: config.titleOverride || state.title || "Series",
            manualBreaks: manualBreaksRemaining,
          });
          volume.volumeIndex = volumeCount + 1;
          if (await emitVolume(volume, cover)) volumeCount += 1;
          collected.splice(0, volume.chapters.length);
          flushedCount += volume.chapters.length;
        }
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
