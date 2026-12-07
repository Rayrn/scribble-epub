import assert from "node:assert/strict";
import test from "node:test";
import { ChapterCache } from "../../../extension/lib/cache.js";

function createIndexedDbMock() {
  const databases = new Map();

  function request(transaction, operation) {
    const result = { result: undefined, error: null, onsuccess: null, onerror: null };
    if (transaction) transaction.pending += 1;
    queueMicrotask(() => {
      try {
        result.result = operation();
        result.onsuccess?.();
      } catch (error) {
        result.error = error;
        result.onerror?.();
      } finally {
        if (transaction) {
          transaction.pending -= 1;
          transaction.scheduleComplete();
        }
      }
    });
    return result;
  }

  class Transaction {
    constructor(db, names, mode) {
      this.db = db;
      this.names = Array.isArray(names) ? names : [names];
      this.mode = mode;
      this.pending = 0;
      this.oncomplete = null;
      this.onerror = null;
      this.onabort = null;
      this.completionQueued = false;
    }
    objectStore(name) {
      assert.ok(this.names.includes(name), `Store ${name} is outside this transaction`);
      const records = this.db.stores.get(name).records;
      const keyPath = this.db.stores.get(name).keyPath;
      const makeIndex = (field) => ({
        get: (value) => request(this, () => [...records.values()].find((row) => row[field] === value)),
        getAll: (value) => request(this, () => [...records.values()].filter((row) => row[field] === value)),
        count: (value) => request(this, () => [...records.values()].filter((row) => row[field] === value).length),
        openCursor: (value) => {
          const rows = [...records.values()].filter((row) => row[field] === value);
          const cursorRequest = { result: null, error: null, onsuccess: null, onerror: null };
          let index = 0;
          const advance = () => {
            this.pending += 1;
            queueMicrotask(() => {
              const row = rows[index];
              cursorRequest.result = row ? { value: row, continue: () => { index += 1; advance(); } } : null;
              cursorRequest.onsuccess?.();
              this.pending -= 1;
              this.scheduleComplete();
            });
          };
          advance();
          return cursorRequest;
        },
      });
      return {
        get: (key) => request(this, () => records.get(key)),
        getAll: () => request(this, () => [...records.values()]),
        put: (record, explicitKey) => request(this, () => {
          const key = explicitKey ?? record[keyPath];
          records.set(key, record);
          return key;
        }),
        delete: (key) => request(this, () => records.delete(key)),
        index: (name) => makeIndex(this.db.stores.get(name === "byUrl" || name === "bySeries" ? "chapters" : name)?.indexes.get(name)),
      };
    }
    scheduleComplete() {
      if (this.pending !== 0 || this.completionQueued) return;
      this.completionQueued = true;
      queueMicrotask(() => {
        this.completionQueued = false;
        if (this.pending === 0) this.oncomplete?.();
      });
    }
  }

  return {
    open(name) {
      const db = databases.get(name) || {
        stores: new Map(),
        objectStoreNames: { contains(storeName) { return db.stores.has(storeName); } },
        createObjectStore(storeName, { keyPath = null } = {}) {
          const store = { keyPath, records: new Map(), indexes: new Map() };
          db.stores.set(storeName, store);
          return { createIndex(indexName, field) { store.indexes.set(indexName, field); } };
        },
        transaction(names, mode) { return new Transaction(db, names, mode); },
      };
      databases.set(name, db);
      const req = { result: db, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
      queueMicrotask(() => {
        req.onupgradeneeded?.();
        queueMicrotask(() => req.onsuccess?.());
      });
      return req;
    },
  };
}

function createFailingIndexedDb({ requestError = null, transactionError = null }) {
  const db = {
    objectStoreNames: { contains: () => true },
    transaction() {
      const tx = {
        abort() {
          queueMicrotask(() => tx.onabort?.());
        },
        objectStore() {
          return {
            get() {
              const req = {};
              queueMicrotask(() => {
                req.error = requestError;
                req.onerror?.();
              });
              return req;
            },
            put() {
              queueMicrotask(() => {
                tx.error = transactionError;
                tx.onerror?.();
              });
            },
          };
        },
      };
      return tx;
    },
  };
  return {
    open() {
      const req = { result: db };
      queueMicrotask(() => req.onsuccess?.());
      return req;
    },
  };
}

test("chapter cache persists, indexes, imports, and clears per-series data", async () => {
  const previousIndexedDb = globalThis.indexedDB;
  globalThis.indexedDB = createIndexedDbMock();
  try {
    const cache = new ChapterCache();
    await cache.saveSeries({ seriesId: "series-a", title: "Original", author: "Author" });
    await cache.saveSeries({ seriesId: "series-a", title: "Updated" });
    await cache.saveSeries({ seriesId: "series-b", title: "Other" });

    const first = await cache.saveChapter({
      seriesId: "series-a", chapterId: "1", title: "Chapter 1", url: "/a/1", prevUrl: null,
    });
    await cache.saveChapter({
      seriesId: "series-a", chapterId: "2", title: "Chapter 2", url: "/a/2", prevUrl: "/a/1",
    });
    await cache.saveChapter({
      seriesId: "series-b", chapterId: "1", title: "Chapter 1", url: "/b/1",
    });

    assert.equal(first.key, ChapterCache.chapterKey("series-a", "1"));
    assert.equal((await cache.getSeries("series-a")).author, "Author");
    assert.equal((await cache.getChapterByUrl("/a/1")).key, first.key);
    assert.equal((await cache.getChapterById("series-a", 2)).url, "/a/2");
    assert.equal((await cache.getChaptersForSeries("series-a")).length, 2);
    assert.equal(await cache.countChaptersForSeries("series-a"), 2);
    assert.deepEqual([...await cache.getNextUrlMapForSeries("series-a")], [["/a/1", "/a/2"]]);
    assert.deepEqual((await cache.listAllSeries()).map(({ seriesId }) => seriesId).sort(), ["series-a", "series-b"]);

    assert.equal(await cache.clearChaptersForSeries("series-a", ["2", "2"]), 1);
    assert.equal(await cache.countChaptersForSeries("series-a"), 1);
    assert.equal(await cache.importSeriesArchive(
      { seriesId: "series-c", title: "Imported" },
      [{ seriesId: "series-c", chapterId: "8", title: "Chapter 8", url: "/c/8" }],
    ), 1);
    assert.equal((await cache.getChapterById("series-c", "8")).url, "/c/8");
    await cache.clearSeriesCache("series-a");
    assert.equal(await cache.getSeries("series-a"), null);
    assert.equal(await cache.countChaptersForSeries("series-a"), 0);
  } finally {
    if (previousIndexedDb === undefined) delete globalThis.indexedDB;
    else globalThis.indexedDB = previousIndexedDb;
  }
});

test("cache reads and writes reject when IndexedDB reports request or transaction errors", async () => {
  const previousIndexedDb = globalThis.indexedDB;
  try {
    const requestError = new Error("IndexedDB request failed");
    globalThis.indexedDB = createFailingIndexedDb({ requestError });
    await assert.rejects(new ChapterCache().getSeries("series-a"), requestError);
    await assert.rejects(
      new ChapterCache().importSeriesArchive({ seriesId: "series-a" }, []),
      /Cache import was cancelled/,
    );

    const transactionError = new Error("IndexedDB transaction failed");
    globalThis.indexedDB = createFailingIndexedDb({ transactionError });
    await assert.rejects(new ChapterCache().saveChapter({
      seriesId: "series-a", chapterId: "1", title: "Chapter 1",
    }), transactionError);
  } finally {
    if (previousIndexedDb === undefined) delete globalThis.indexedDB;
    else globalThis.indexedDB = previousIndexedDb;
  }
});
