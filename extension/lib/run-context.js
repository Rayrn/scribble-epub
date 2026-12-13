/**
 * Shape of a background run's configuration, shared by the side panel that builds it,
 * the service worker that persists it, and the side panel that restores it after reconnecting.
 */

/** Story fields a run needs and the side panel restores. */
export const RUN_STATE_KEYS = [
  "mode", "seriesId", "seriesUrl", "title", "author", "coverUrl", "description", "genres",
  "totalChapters", "firstChapterUrl", "continueChapterUrl", "continueChapterLabel",
  "tocEntries", "startBySeriesIndex", "startUrl", "startLabel", "grabAllRemaining",
];

/** Run settings, alongside `state`, that the side panel restores. */
export const RUN_CONFIG_KEYS = [
  "startNumber", "totalToGrab", "chunkSize", "manualBreaks", "skipUrls", "delaySeconds",
  "options", "titleOverride", "authorOverride",
];
