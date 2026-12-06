/**
 * IndexedDB cache for Scribble Hub series metadata and raw chapters.
 * Caching raw chapters locally makes runs resumable and lets users re-bundle
 * into different chunk sizes or TTS cleanup settings instantaneously.
 */

const DB_NAME = "scribble-to-epub-cache";
const DB_VERSION = 1;
const SERIES_STORE = "series";
const CHAPTERS_STORE = "chapters";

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

  async saveSeries(seriesData) {
    if (!seriesData?.seriesId) return;
    const db = await this.open();
    const existing = await this.getSeries(seriesData.seriesId);
    const merged = {
      ...(existing || {}),
      ...seriesData,
      updatedAt: Date.now(),
    };
    return new Promise((resolve, reject) => {
      const tx = db.transaction(SERIES_STORE, "readwrite");
      tx.objectStore(SERIES_STORE).put(merged);
      tx.oncomplete = () => resolve(merged);
      tx.onerror = () => reject(tx.error);
    });
  }

  async getSeries(seriesId) {
    if (!seriesId) return null;
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(SERIES_STORE, "readonly");
      const req = tx.objectStore(SERIES_STORE).get(String(seriesId));
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }

  async listAllSeries() {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(SERIES_STORE, "readonly");
      const req = tx.objectStore(SERIES_STORE).getAll();
      req.onsuccess = () => {
        const list = req.result || [];
        list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        resolve(list);
      };
      req.onerror = () => reject(req.error);
    });
  }

  async saveChapter(chapter) {
    if (!chapter?.seriesId || !chapter?.chapterId) return;
    const db = await this.open();
    const record = {
      ...chapter,
      key: ChapterCache.chapterKey(chapter.seriesId, chapter.chapterId),
      fetchedAt: chapter.fetchedAt || Date.now(),
    };
    return new Promise((resolve, reject) => {
      const tx = db.transaction(CHAPTERS_STORE, "readwrite");
      tx.objectStore(CHAPTERS_STORE).put(record);
      tx.oncomplete = () => resolve(record);
      tx.onerror = () => reject(tx.error);
    });
  }

  async getChapterByUrl(url) {
    if (!url) return null;
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(CHAPTERS_STORE, "readonly");
      const idx = tx.objectStore(CHAPTERS_STORE).index("byUrl");
      const req = idx.get(url);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }

  async getChapterById(seriesId, chapterId) {
    if (!seriesId || !chapterId) return null;
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(CHAPTERS_STORE, "readonly");
      const req = tx.objectStore(CHAPTERS_STORE).get(
        ChapterCache.chapterKey(String(seriesId), String(chapterId))
      );
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }

  async getChaptersForSeries(seriesId) {
    if (!seriesId) return [];
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(CHAPTERS_STORE, "readonly");
      const idx = tx.objectStore(CHAPTERS_STORE).index("bySeries");
      const req = idx.getAll(String(seriesId));
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  async getNextUrlMapForSeries(seriesId) {
    if (!seriesId) return new Map();
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const nextUrlByPreviousUrl = new Map();
      const tx = db.transaction(CHAPTERS_STORE, "readonly");
      const idx = tx.objectStore(CHAPTERS_STORE).index("bySeries");
      const req = idx.openCursor(String(seriesId));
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
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(CHAPTERS_STORE, "readonly");
      const idx = tx.objectStore(CHAPTERS_STORE).index("bySeries");
      const req = idx.count(String(seriesId));
      req.onsuccess = () => resolve(req.result || 0);
      req.onerror = () => reject(req.error);
    });
  }

  async clearSeriesCache(seriesId) {
    if (!seriesId) return;
    const db = await this.open();
    const chapters = await this.getChaptersForSeries(seriesId);
    return new Promise((resolve, reject) => {
      const tx = db.transaction([SERIES_STORE, CHAPTERS_STORE], "readwrite");
      tx.objectStore(SERIES_STORE).delete(String(seriesId));
      const chStore = tx.objectStore(CHAPTERS_STORE);
      for (const ch of chapters) {
        chStore.delete(ch.key);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async clearChaptersForSeries(seriesId, chapterIds) {
    if (!seriesId || !Array.isArray(chapterIds) || chapterIds.length === 0) return 0;
    const db = await this.open();
    const keys = [...new Set(chapterIds.map((id) => String(id)))].map((id) =>
      ChapterCache.chapterKey(String(seriesId), id)
    );
    return new Promise((resolve, reject) => {
      const tx = db.transaction(CHAPTERS_STORE, "readwrite");
      const store = tx.objectStore(CHAPTERS_STORE);
      for (const key of keys) store.delete(key);
      tx.oncomplete = () => resolve(keys.length);
      tx.onerror = () => reject(tx.error);
    });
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
        seriesStore.put({
          ...(getSeries.result || {}),
          ...seriesData,
          updatedAt: Date.now(),
        });
        const chapterStore = tx.objectStore(CHAPTERS_STORE);
        for (const chapter of chapters) {
          chapterStore.put({
            ...chapter,
            key: ChapterCache.chapterKey(chapter.seriesId, chapter.chapterId),
            fetchedAt: chapter.fetchedAt || Date.now(),
          });
        }
      };
      getSeries.onerror = () => tx.abort();
      tx.oncomplete = () => resolve(chapters.length);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error("Cache import was cancelled."));
    });
  }
}
