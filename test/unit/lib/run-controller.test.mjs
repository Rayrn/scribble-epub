import assert from "node:assert/strict";
import test from "node:test";
import { resolveEpubMetadata, runDownloadJob } from "../../../extension/lib/run-controller.js";

test("EPUB metadata uses fetched values unless the user supplied overrides", () => {
  const resolved = resolveEpubMetadata({ title: "Fetched Story", author: "Fetched Author" }, {});
  assert.deepEqual(resolved, { seriesTitle: "Fetched Story", author: "Fetched Author" });

  const overridden = resolveEpubMetadata(
    { title: "Fetched Story", author: "Fetched Author" },
    { titleOverride: "Edited Title", authorOverride: "Edited Author" },
  );
  assert.deepEqual(overridden, { seriesTitle: "Edited Title", author: "Edited Author" });
});

test("EPUB metadata has stable fallbacks when both cache and user input are empty", () => {
  assert.deepEqual(resolveEpubMetadata({}, {}), {
    seriesTitle: "Untitled Series",
    author: "Unknown Author",
  });
});

test("download orchestration reuses cached chapters and fetches only the missing continuation", async () => {
  const fetchedUrls = [];
  const saved = [];
  const emitted = [];
  const statuses = [];
  const cachedChapter = {
    seriesId: "series-a", chapterId: "1", title: "Chapter 1", url: "/chapter/1",
    nextUrl: "/chapter/2", rawContentHtml: "cached body",
  };
  class CacheMock {
    async getNextUrlMapForSeries() { return new Map(); }
    async getChapterByUrl(url) { return url === cachedChapter.url ? cachedChapter : null; }
    async getChapterById() { return null; }
    async saveChapter(chapter) { saved.push(chapter); return chapter; }
    async saveSeries() {}
  }
  class FetcherMock {
    constructor(options) { this.delayMs = options.delayMs; }
    async fetchDocument(url) { fetchedUrls.push(url); return { url }; }
    async fetchBinary() { throw new Error("Cover fetch should not be needed."); }
    async clearNavigationHeaders() {}
  }

  const result = await runDownloadJob({
    state: {
      mode: "chapter", seriesId: "series-a", title: "Example", author: "Author",
      startUrl: cachedChapter.url, tocEntries: [], grabAllRemaining: false,
    },
    options: { includeCover: false, removeAuthorNotes: true, cleanDividers: true, flattenTables: true },
    startNumber: 1, totalToGrab: 2, chunkSize: 10, delaySeconds: 0,
  }, {
    dependencies: {
      ChapterCache: CacheMock,
      ScribbleFetcher: FetcherMock,
      classifyScribbleUrl: () => ({ kind: "chapter", seriesId: "series-a", chapterId: "2" }),
      parseChapterDocument: (_document, url) => ({
        seriesId: "series-a", chapterId: "2", title: "Chapter 2", url,
        rawContentHtml: "fresh body", nextUrl: null,
      }),
      chunkChaptersIntoVolumes: (chapters) => [{
        bookTitle: "Example", filename: "Example - Ch 0001-0002.epub", volumeIndex: 1, chapters,
      }],
      buildEpubBytes: async ({ chapters }) => new TextEncoder().encode(chapters.map((chapter) => chapter.title).join(",")),
      sanitizeFilename: (filename) => filename,
    },
    onStatus: (status) => statuses.push(status),
    onVolume: async (bytes, filename) => emitted.push({ text: new TextDecoder().decode(bytes), filename }),
  });

  assert.deepEqual(fetchedUrls, ["/chapter/2"]);
  assert.equal(saved.length, 1);
  assert.equal(result.collectedCount, 2);
  assert.deepEqual(emitted, [{
    text: "Chapter 1,Chapter 2",
    filename: "Example - Ch 0001-0002.epub",
  }]);
  assert.match(statuses.at(-1).banner, /Packed 2 chapter/);
});

test("cancellation keeps the cached chapter and always clears navigation headers", async () => {
  const abort = new AbortController();
  const emitted = [];
  const statuses = [];
  let clearedHeaders = 0;
  const cachedChapter = {
    seriesId: "series-a", chapterId: "1", title: "Chapter 1", url: "/chapter/1",
    nextUrl: "/chapter/2", rawContentHtml: "cached body",
  };
  class CacheMock {
    async getNextUrlMapForSeries() { return new Map(); }
    async getChapterByUrl(url) {
      if (url === cachedChapter.url) {
        abort.abort();
        return cachedChapter;
      }
      return null;
    }
    async getChapterById() { return null; }
    async saveSeries() {}
  }
  class FetcherMock {
    constructor() { this.delayMs = 0; }
    async clearNavigationHeaders() { clearedHeaders += 1; }
  }

  await assert.rejects(runDownloadJob({
    state: {
      mode: "chapter", seriesId: "series-a", title: "Example", author: "Author",
      startUrl: cachedChapter.url, tocEntries: [], grabAllRemaining: false,
    },
    options: { includeCover: false },
    startNumber: 1, totalToGrab: 2, chunkSize: 10, delaySeconds: 0,
  }, {
    signal: abort.signal,
    dependencies: {
      ChapterCache: CacheMock,
      ScribbleFetcher: FetcherMock,
      classifyScribbleUrl: () => ({ kind: "chapter", seriesId: "series-a", chapterId: "2" }),
      chunkChaptersIntoVolumes: (chapters) => [{
        bookTitle: "Example", filename: "Example - Ch 0001-0001.epub", volumeIndex: 1, chapters,
      }],
      buildEpubBytes: async () => new Uint8Array([1]),
      sanitizeFilename: (filename) => filename,
    },
    onStatus: (status) => statuses.push(status),
    onVolume: async (_bytes, filename) => emitted.push(filename),
  }), { name: "AbortError" });

  assert.deepEqual(emitted, []);
  assert.match(statuses.at(-1).banner, /Stopped cleanly\. 1 chapter/);
  assert.equal(clearedHeaders, 1);
});
