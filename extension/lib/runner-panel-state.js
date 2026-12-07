import { extractChapterNumberFromTitle } from "./scribblehub.js";

export function restoreContextForNewRunnerRun(previousStatus, nextStatus, restoreContext) {
  const nextRunId = nextStatus?.context?.runId;
  const isNewRun = !previousStatus?.running
    || (nextRunId != null && nextRunId !== previousStatus?.context?.runId);
  if (!nextStatus?.running || !isNewRun || !nextStatus.context?.state?.seriesId) {
    return false;
  }
  restoreContext(nextStatus.context);
  return true;
}

export function canStartBackgroundRun(isRunning, updateInProgress) {
  return !isRunning && !updateInProgress;
}

export function localOperationOwnsPanel(localOperationActive, remoteRunActive) {
  return Boolean(localOperationActive && !remoteRunActive);
}

export function mergeGeneratedVolumes(existingVolumes, backgroundVolumes) {
  return [
    ...existingVolumes.filter((volume) => !volume.background),
    ...backgroundVolumes.map((volume) => ({
      filename: volume.filename,
      blobUrl: volume.url,
      background: true,
    })),
  ];
}

export function getBackgroundVolumeSignature(volumes) {
  return volumes.map((volume) => `${volume.url}\n${volume.filename}`).join("\n\n");
}

export function resetRunnerSeriesState(state) {
  state.tocEntries = [];
  state.newestCachedChapter = null;
}

export function applyCachedSeriesIfCurrent(state, seriesId, selectedSeriesId, cachedSeries) {
  if (!cachedSeries || selectedSeriesId !== seriesId) return false;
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
  return true;
}

export async function hydrateCachedSeriesState(state, seriesId, {
  getSelectedSeriesId,
  getSeries,
  getChapters,
}) {
  const [cachedSeries, chapters] = await Promise.all([
    getSeries(seriesId),
    getChapters(seriesId),
  ]);

  // Cache reads can finish after the user has selected another story.
  if (getSelectedSeriesId() !== seriesId) {
    return { applied: false, chapter: null };
  }

  applyCachedSeriesIfCurrent(state, seriesId, seriesId, cachedSeries);
  const newest = applyNewestCachedChapterIfCurrent(state, seriesId, seriesId, chapters);
  return { applied: true, chapter: newest.chapter };
}

export function applyNewestCachedChapterIfCurrent(state, seriesId, selectedSeriesId, chapters) {
  if (selectedSeriesId !== seriesId) return { applied: false, chapter: null };
  const ordered = [...chapters].sort(compareCachedChapterOrder);
  state.newestCachedChapter = ordered.at(-1) || null;
  return { applied: true, chapter: state.newestCachedChapter };
}

export function compareCachedChapterOrder(a, b) {
  // Scribble Hub chapter numbers can restart in each book and are absent on interludes.
  // The series chapter ID is the stable sequence across those boundaries.
  const aId = Number(a.chapterId);
  const bId = Number(b.chapterId);
  if (Number.isFinite(aId) && Number.isFinite(bId) && aId !== bId) return aId - bId;
  const aNumber = extractChapterNumberFromTitle(a.title);
  const bNumber = extractChapterNumberFromTitle(b.title);
  if (aNumber != null && bNumber != null && aNumber !== bNumber) return aNumber - bNumber;
  return (Number(a.fetchedAt) || 0) - (Number(b.fetchedAt) || 0);
}
