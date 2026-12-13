/**
 * IndexedDB cache for Scribble Hub series metadata and raw chapters.
 * Caching raw chapters locally makes runs resumable and lets users re-bundle
 * into different chunk sizes or TTS cleanup settings instantaneously.
 */

const DB_NAME = "scribble-to-epub-cache";
const DB_VERSION = 1;
const SERIES_STORE = "series";
const CHAPTERS_STORE = "chapters";

function chapterRecord(chapter) {
  return {
    ...chapter,
    key: ChapterCache.chapterKey(chapter.seriesId, chapter.chapterId),
    fetchedAt: chapter.fetchedAt || Date.now(),
  };
}

export class ChapterCache {
  constructor() {
    this.dbPromise = null;
  }

  open() {
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(SERIES_STORE)) {
          db.createObjectStore(SERIES_STORE, { keyPath: "seriesId" });
        }
        if (!db.objectStoreNames.contains(CHAPTERS_STORE)) {
          const store = db.createObjectStore(CHAPTERS_STORE, { keyPath: "key" });
          store.createIndex("bySeries", "seriesId", { unique: false });
          store.createIndex("byUrl", "url", { unique: true });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return this.dbPromise;
  }

  static chapterKey(seriesId, chapterId) {
    return `${seriesId}:${chapterId}`;
  }

  /** Run one read request and resolve with its result, or `fallback` when it is empty. */
  async read(storeName, createRequest, fallback = null) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const req = createRequest(db.transaction(storeName, "readonly").objectStore(storeName));
      req.onsuccess = () => resolve(req.result || fallback);
      req.onerror = () => reject(req.error);
    });
  }

  /** Run writes in one transaction and resolve with `result` once it commits. */
  async write(storeNames, applyWrites, result) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeNames, "readwrite");
      applyWrites(tx);
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error);
    });
  }

  async saveSeries(seriesData) {
    if (!seriesData?.seriesId) return;
    const existing = await this.getSeries(seriesData.seriesId);
    const merged = { ...(existing || {}), ...seriesData, updatedAt: Date.now() };
    return this.write(SERIES_STORE, (tx) => tx.objectStore(SERIES_STORE).put(merged), merged);
  }

  async getSeries(seriesId) {
    if (!seriesId) return null;
    return this.read(SERIES_STORE, (store) => store.get(String(seriesId)));
  }

  async saveChapter(chapter) {
    if (!chapter?.seriesId || !chapter?.chapterId) return;
    const record = chapterRecord(chapter);
    return this.write(CHAPTERS_STORE, (tx) => tx.objectStore(CHAPTERS_STORE).put(record), record);
  }

  async getChapterByUrl(url) {
    if (!url) return null;
    return this.read(CHAPTERS_STORE, (store) => store.index("byUrl").get(url));
  }

  async getChapterById(seriesId, chapterId) {
    if (!seriesId || !chapterId) return null;
    const key = ChapterCache.chapterKey(String(seriesId), String(chapterId));
    return this.read(CHAPTERS_STORE, (store) => store.get(key));
  }

  async getChaptersForSeries(seriesId) {
    if (!seriesId) return [];
    return this.read(CHAPTERS_STORE, (store) => store.index("bySeries").getAll(String(seriesId)), []);
  }

  async getNextUrlMapForSeries(seriesId) {
    if (!seriesId) return new Map();
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const nextUrlByPreviousUrl = new Map();
      const req = db.transaction(CHAPTERS_STORE, "readonly")
        .objectStore(CHAPTERS_STORE).index("bySeries").openCursor(String(seriesId));
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) {
          resolve(nextUrlByPreviousUrl);
          return;
        }
        const { prevUrl, url } = cursor.value;
        if (prevUrl && url) nextUrlByPreviousUrl.set(prevUrl, url);
        cursor.continue();
      };
      req.onerror = () => reject(req.error);
    });
  }

  async countChaptersForSeries(seriesId) {
    if (!seriesId) return 0;
    return this.read(CHAPTERS_STORE, (store) => store.index("bySeries").count(String(seriesId)), 0);
  }

  async clearSeriesCache(seriesId) {
    if (!seriesId) return;
    const chapters = await this.getChaptersForSeries(seriesId);
    return this.write([SERIES_STORE, CHAPTERS_STORE], (tx) => {
      tx.objectStore(SERIES_STORE).delete(String(seriesId));
      const chapterStore = tx.objectStore(CHAPTERS_STORE);
      for (const chapter of chapters) chapterStore.delete(chapter.key);
    });
  }

  async clearChaptersForSeries(seriesId, chapterIds) {
    if (!seriesId || !Array.isArray(chapterIds) || chapterIds.length === 0) return 0;
    const keys = [...new Set(chapterIds.map(String))].map((id) => ChapterCache.chapterKey(String(seriesId), id));
    return this.write(CHAPTERS_STORE, (tx) => {
      const store = tx.objectStore(CHAPTERS_STORE);
      for (const key of keys) store.delete(key);
    }, keys.length);
  }

  async importSeriesArchive(seriesData, chapters) {
    if (!seriesData?.seriesId || !Array.isArray(chapters)) {
      throw new Error("Invalid cache archive.");
    }
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction([SERIES_STORE, CHAPTERS_STORE], "readwrite");
      const seriesStore = tx.objectStore(SERIES_STORE);
      const getSeries = seriesStore.get(String(seriesData.seriesId));
      getSeries.onsuccess = () => {
        seriesStore.put({ ...(getSeries.result || {}), ...seriesData, updatedAt: Date.now() });
        const chapterStore = tx.objectStore(CHAPTERS_STORE);
        for (const chapter of chapters) chapterStore.put(chapterRecord(chapter));
      };
      getSeries.onerror = () => tx.abort();
      tx.oncomplete = () => resolve(chapters.length);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error("Cache import was cancelled."));
    });
  }
}
