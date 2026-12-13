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

test("skipped chapters remain cached but are omitted from EPUB output", async () => {
  const fetchedUrls = [];
  const cachedChapters = [];
  let epubChapters = [];
  let emitted = 0;
  class CacheMock {
    async getChapterByUrl() { return null; }
    async getChapterById() { return null; }
    async saveChapter(chapter) { cachedChapters.push(chapter); return chapter; }
  }
  class FetcherMock {
    constructor() {}
    async fetchDocument(url) { fetchedUrls.push(url); return { url }; }
    async clearNavigationHeaders() {}
  }

  const result = await runDownloadJob({
    state: {
      mode: "series", seriesId: "series-a", seriesUrl: "/series", title: "Example", author: "Author",
      totalChapters: 2, startBySeriesIndex: true, startUrl: "/chapter/1", grabAllRemaining: false,
      tocEntries: [
        { index: 1, title: "Chapter 1", url: "/chapter/1" },
        { index: 2, title: "Announcement!", url: "/chapter/2" },
      ],
    },
    options: { includeCover: false },
    startNumber: 1, totalToGrab: 2, chunkSize: 2, delaySeconds: 0,
    manualBreaks: [1], skipUrls: ["/chapter/2"],
  }, {
    dependencies: {
      ChapterCache: CacheMock,
      ScribbleFetcher: FetcherMock,
      parseChapterDocument: (_document, url) => ({
        seriesId: "series-a", chapterId: url.slice(-1), title: url.endsWith("2") ? "Announcement!" : "Chapter 1",
        url, rawContentHtml: "body",
      }),
      buildEpubBytes: async ({ chapters }) => {
        epubChapters = chapters;
        return new Uint8Array([1]);
      },
    },
    onVolume: async () => { emitted += 1; },
  });

  assert.deepEqual(fetchedUrls, ["/chapter/1", "/chapter/2"]);
  assert.equal(cachedChapters.length, 2);
  assert.deepEqual(epubChapters.map(({ title }) => title), ["Chapter 1"]);
  assert.equal(emitted, 1);
  assert.deepEqual(result, { collectedCount: 2, packedCount: 1, omittedCount: 1, volumeCount: 1 });
});

test("title lookahead honours an edited split and keeps announcement selections omitted", async () => {
  const tocEntries = Array.from({ length: 20 }, (_, index) => ({
    index: index + 1,
    title: "Chapter " + (index + 1) + ": Story",
    url: "/chapter/" + (index + 1),
    seriesId: "series-a",
    chapterId: String(index + 1),
  }));
  tocEntries[3].title = "Announcement! Update";
  tocEntries[9].title = "Interlude – At the Gate";
  const cachedChapters = new Map(tocEntries.map((entry) => [entry.url, {
    ...entry,
    rawContentHtml: "<p>" + entry.title + "</p>",
  }]));
  let chaptersRead = 0;
  class CacheMock {
    async getChapterByUrl(url) {
      chaptersRead += 1;
      return cachedChapters.get(url) || null;
    }
    async getNextUrlMapForSeries() { return new Map(); }
  }
  class FetcherMock {
    constructor() {}
    async clearNavigationHeaders() {}
  }

  const runWithBreaks = async (manualBreaks) => {
    const emittedTitles = [];
    const chaptersReadAtEmit = [];
    chaptersRead = 0;
    const result = await runDownloadJob({
      state: {
        mode: "series",
        seriesId: "series-a",
        seriesUrl: "/series",
        title: "Example",
        author: "Author",
        totalChapters: 20,
        startBySeriesIndex: true,
        startUrl: tocEntries[0].url,
        tocEntries,
        grabAllRemaining: false,
      },
      options: { includeCover: false },
      startNumber: 1,
      totalToGrab: 20,
      chunkSize: 10,
      delaySeconds: 0,
      manualBreaks,
      skipUrls: [tocEntries[3].url],
    }, {
      dependencies: {
        ChapterCache: CacheMock,
        ScribbleFetcher: FetcherMock,
        buildEpubBytes: async ({ chapters }) => {
          emittedTitles.push(chapters.map(({ title }) => title));
          chaptersReadAtEmit.push(chaptersRead);
          return new Uint8Array([1]);
        },
      },
    });
    return { emittedTitles, chaptersReadAtEmit, result };
  };

  const automatic = await runWithBreaks([]);
  assert.deepEqual(automatic.emittedTitles, [
    [
      "Chapter 1: Story", "Chapter 2: Story", "Chapter 3: Story",
      "Chapter 5: Story", "Chapter 6: Story", "Chapter 7: Story",
      "Chapter 8: Story", "Chapter 9: Story",
    ],
    [
      "Interlude – At the Gate", "Chapter 11: Story", "Chapter 12: Story",
      "Chapter 13: Story", "Chapter 14: Story", "Chapter 15: Story",
      "Chapter 16: Story", "Chapter 17: Story", "Chapter 18: Story",
      "Chapter 19: Story",
    ],
    ["Chapter 20: Story"],
  ]);
  assert.deepEqual(automatic.result, { collectedCount: 20, packedCount: 19, omittedCount: 1, volumeCount: 3 });

  const edited = await runWithBreaks([12]);
  assert.deepEqual(edited.emittedTitles, [
    [
      "Chapter 1: Story", "Chapter 2: Story", "Chapter 3: Story",
      "Chapter 5: Story", "Chapter 6: Story", "Chapter 7: Story",
      "Chapter 8: Story", "Chapter 9: Story", "Interlude – At the Gate",
      "Chapter 11: Story", "Chapter 12: Story",
    ],
    [
      "Chapter 13: Story", "Chapter 14: Story", "Chapter 15: Story",
      "Chapter 16: Story", "Chapter 17: Story", "Chapter 18: Story",
      "Chapter 19: Story", "Chapter 20: Story",
    ],
  ]);
  assert.deepEqual(edited.result, { collectedCount: 20, packedCount: 19, omittedCount: 1, volumeCount: 2 });

  // An edited split further away than the chunk size plus its window holds back title lookahead.
  const farSplit = await runWithBreaks([18]);
  assert.deepEqual(farSplit.emittedTitles.map((titles) => titles.length), [17, 2]);
  assert.deepEqual(farSplit.result, { collectedCount: 20, packedCount: 19, omittedCount: 1, volumeCount: 2 });

  // A split past the end of the complete chapter list can never be reached, so it must not hold
  // back automatic splitting: the first EPUB still arrives mid-run.
  const pastEnd = await runWithBreaks([25]);
  assert.deepEqual(pastEnd.emittedTitles, automatic.emittedTitles);
  assert.ok(pastEnd.chaptersReadAtEmit[0] < 20, `first EPUB after ${pastEnd.chaptersReadAtEmit[0]} chapters`);
  assert.deepEqual(pastEnd.chaptersReadAtEmit, automatic.chaptersReadAtEmit);

  // A split exactly at the end is kept, as in the chunker and re-pack: everything before it is one volume.
  const atEnd = await runWithBreaks([20]);
  assert.deepEqual(atEnd.emittedTitles.map((titles) => titles.length), [19]);
  assert.deepEqual(atEnd.result, { collectedCount: 20, packedCount: 19, omittedCount: 1, volumeCount: 1 });
});

test("a skipped TOC chapter stays omitted when its cache URL differs", async () => {
  const cachedChapter = {
    seriesId: "series-a", chapterId: "2", title: "Announcement!", url: "/cached/chapter/2",
    rawContentHtml: "body",
  };
  let epubChapters = [];
  class CacheMock {
    async getNextUrlMapForSeries() { return new Map(); }
    async getChapterByUrl() { return null; }
    async getChapterById() { return cachedChapter; }
  }
  class FetcherMock {
    constructor() {}
    async clearNavigationHeaders() {}
  }

  const result = await runDownloadJob({
    state: {
      mode: "series", seriesId: "series-a", seriesUrl: "/series", title: "Example", author: "Author",
      totalChapters: 1, startBySeriesIndex: true, startUrl: "/toc/chapter/2", grabAllRemaining: false,
      tocEntries: [{
        index: 1, title: "Announcement!", url: "/toc/chapter/2", seriesId: "series-a", chapterId: "2",
      }],
    },
    options: { includeCover: false },
    startNumber: 1, totalToGrab: 1, chunkSize: 1, delaySeconds: 0,
    skipUrls: ["/toc/chapter/2"],
  }, {
    dependencies: {
      ChapterCache: CacheMock,
      ScribbleFetcher: FetcherMock,
      classifyScribbleUrl: () => ({ kind: "chapter", seriesId: "series-a", chapterId: "2" }),
      buildEpubBytes: async ({ chapters }) => {
        epubChapters = chapters;
        return new Uint8Array([1]);
      },
    },
  });

  assert.equal(epubChapters.length, 0);
  assert.deepEqual(result, { collectedCount: 1, packedCount: 0, omittedCount: 1, volumeCount: 0 });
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

test("series TOC runs fetch missing metadata and covers while emitting each configured volume", async () => {
  const fetched = [];
  const emitted = [];
  const savedSeries = [];
  const epubOptions = [];
  let coverOptions;
  class CacheMock {
    async getChapterByUrl() { return null; }
    async getChapterById() { return null; }
    async saveChapter(chapter) { return chapter; }
    async saveSeries(series) { savedSeries.push(series); }
  }
  class FetcherMock {
    constructor(options) { this.delayMs = options.delayMs; this.onWaitTick = options.onWaitTick; }
    async fetchDocument(url) { fetched.push(url); return { url }; }
    async fetchBinary(url, options) { coverOptions = { url, ...options }; return new Uint8Array([9]); }
    async clearNavigationHeaders() {}
  }
  const tocEntries = [
    { index: 1, title: "Chapter 1", url: "/chapter/1" },
    { index: 2, title: "Chapter 2", url: "/chapter/2" },
  ];
  const result = await runDownloadJob({
    state: {
      mode: "series", seriesId: "series-a", seriesUrl: "/series", title: "", author: "Unknown Author",
      coverUrl: null, description: "", genres: [], totalChapters: 2, startBySeriesIndex: true,
      tocEntries, grabAllRemaining: false,
    },
    options: { includeCover: true, removeAuthorNotes: true, cleanDividers: true, flattenTables: true },
    startNumber: 1, totalToGrab: 2, chunkSize: 1, delaySeconds: 2,
  }, {
    dependencies: {
      ChapterCache: CacheMock,
      ScribbleFetcher: FetcherMock,
      parseSeriesDocument: () => ({
        title: "Fetched Story", author: "Fetched Author", coverUrl: "/cover.jpg",
        description: "Description", genres: ["Fantasy"], totalChapters: 2,
      }),
      parseChapterDocument: (_doc, url) => ({
        seriesId: "series-a", chapterId: url.slice(-1), title: `Chapter ${url.slice(-1)}`,
        url, rawContentHtml: "body",
      }),
      chunkChaptersIntoVolumes: (chapters, options) => [{
        bookTitle: `Volume ${options.startNumber}`, filename: `volume-${options.startNumber}.epub`,
        volumeIndex: 0, chapters: chapters.slice(0, options.chunkSize),
      }],
      buildEpubBytes: async (options) => { epubOptions.push(options); return new Uint8Array([1]); },
      sanitizeFilename: (name) => name,
    },
    onVolume: async (bytes, filename) => emitted.push({ bytes: [...bytes], filename }),
  });

  assert.equal(result.collectedCount, 2);
  assert.deepEqual(fetched, ["/series", "/chapter/1", "/chapter/2"]);
  assert.equal(savedSeries[0].title, "Fetched Story");
  assert.equal(coverOptions.url, "/cover.jpg");
  assert.equal(coverOptions.referer, "/series");
  assert.deepEqual(emitted.map(({ filename }) => filename), ["volume-1.epub", "volume-2.epub"]);
  assert.equal(epubOptions[0].cover[0], 9);
  assert.deepEqual(epubOptions[0].cleanerOptions, {
    removeAuthorNotes: true, cleanDividersForTts: true, flattenTablesForTts: true,
    dedupeTitleHeading: true, unwrapSpoilers: true,
  });
});

test("series TOC fetches missing author metadata even when the title is already known", async () => {
  const fetched = [];
  let epubAuthor;
  class CacheMock {
    async getChapterByUrl() { return null; }
    async getChapterById() { return null; }
    async saveChapter(chapter) { return chapter; }
    async saveSeries() {}
  }
  class FetcherMock {
    constructor() {}
    async fetchDocument(url) { fetched.push(url); return { url }; }
    async clearNavigationHeaders() {}
  }

  await runDownloadJob({
    state: {
      mode: "series", seriesId: "series-a", seriesUrl: "/series", title: "Known Story", author: "",
      coverUrl: null, description: "", genres: [], totalChapters: 1, startBySeriesIndex: true,
      tocEntries: [{ index: 1, title: "Chapter 1", url: "/chapter/1" }], grabAllRemaining: false,
    },
    options: { includeCover: false },
    startNumber: 1, totalToGrab: 1, chunkSize: 1, delaySeconds: 0,
  }, {
    dependencies: {
      ChapterCache: CacheMock,
      ScribbleFetcher: FetcherMock,
      parseSeriesDocument: () => ({ title: "Known Story", author: "Fetched Author", genres: [] }),
      parseChapterDocument: (_document, url) => ({
        seriesId: "series-a", chapterId: "1", title: "Chapter 1", url, rawContentHtml: "body",
      }),
      chunkChaptersIntoVolumes: (chapters) => [{ bookTitle: "Known Story", filename: "story.epub", chapters }],
      buildEpubBytes: async (options) => { epubAuthor = options.author; return new Uint8Array([1]); },
      sanitizeFilename: (name) => name,
    },
  });

  assert.equal(fetched[0], "/series");
  assert.equal(epubAuthor, "Fetched Author");
});

test("metadata verification challenges are surfaced instead of treated as optional metadata failures", async () => {
  class VerificationRequired extends Error {}
  const challenge = new VerificationRequired("Verify your browser before continuing.");
  class CacheMock {
    async getChapterByUrl() {
      return { seriesId: "series-a", chapterId: "1", title: "Chapter 1", url: "/chapter/1", rawContentHtml: "cached" };
    }
    async getNextUrlMapForSeries() { return new Map(); }
    async saveSeries() {}
  }
  class FetcherMock {
    constructor() { this.delayMs = 0; }
    async fetchDocument() { throw challenge; }
    async clearNavigationHeaders() {}
  }

  await assert.rejects(runDownloadJob({
    state: {
      mode: "series", seriesId: "series-a", seriesUrl: "/series", startUrl: "/chapter/1",
      title: "", author: "Unknown Author", tocEntries: [], grabAllRemaining: false,
    },
    options: { includeCover: false }, startNumber: 1, totalToGrab: 1, chunkSize: 1,
  }, {
    dependencies: {
      ChapterCache: CacheMock,
      ScribbleFetcher: FetcherMock,
      ChallengeBlockedError: VerificationRequired,
      chunkChaptersIntoVolumes: () => [{ filename: "volume.epub", chapters: [] }],
      buildEpubBytes: async () => new Uint8Array(),
      sanitizeFilename: (name) => name,
    },
  }), /Verify your browser/);
});

test("series index resolves through the fetcher when the supplied TOC is incomplete", async () => {
  const requested = [];
  const statuses = [];
  class CacheMock {
    async getNextUrlMapForSeries() { return new Map(); }
    async getChapterByUrl() { return { title: "Cached", url: "/resolved", rawContentHtml: "body" }; }
  }
  class FetcherMock {
    constructor() { this.delayMs = 2000; }
    async resolveSeriesChapterByIndex(options) { requested.push(options); return { url: "/resolved" }; }
    async clearNavigationHeaders() {}
  }
  const result = await runDownloadJob({
    state: {
      mode: "series", seriesId: "series-a", seriesUrl: "/series", title: "Story", author: "Author",
      totalChapters: 10, startBySeriesIndex: true, tocEntries: [], grabAllRemaining: false,
    },
    options: { includeCover: false }, startNumber: 4, totalToGrab: 1, chunkSize: 5,
  }, {
    dependencies: {
      ChapterCache: CacheMock,
      ScribbleFetcher: FetcherMock,
      chunkChaptersIntoVolumes: (chapters) => [{
        bookTitle: "Story", filename: "story.epub", volumeIndex: 1, chapters,
      }],
      buildEpubBytes: async () => new Uint8Array(),
    },
    onStatus: (status) => statuses.push(status),
  });
  assert.equal(result.collectedCount, 1);
  assert.equal(requested[0].targetIndex, 4);
  assert.ok(statuses.some(({ detail }) => detail.includes("Locating Chapter #4")));
});

test("an exhausted cached TOC refreshes its last cached chapter to find newer chapters", async () => {
  const fetched = [];
  const cachedChapters = new Map([
    ["/chapter/1", { seriesId: "series-a", title: "Chapter 1", url: "/chapter/1", rawContentHtml: "cached", nextUrl: "/chapter/2" }],
    ["/chapter/2", { seriesId: "series-a", title: "Chapter 2", url: "/chapter/2", rawContentHtml: "cached", nextUrl: null }],
  ]);
  class CacheMock {
    async getNextUrlMapForSeries() { return new Map(); }
    async getChapterByUrl(url) { return cachedChapters.get(url) || null; }
    async getChapterById() { return null; }
    async saveChapter(chapter) { return chapter; }
  }
  class FetcherMock {
    constructor() { this.delayMs = 0; }
    async fetchDocument(url) { fetched.push(url); return { url }; }
    async clearNavigationHeaders() {}
  }

  const result = await runDownloadJob({
    state: {
      mode: "series", seriesId: "series-a", seriesUrl: "/series", title: "Story", author: "Author",
      startUrl: "/chapter/1", totalChapters: 2,
      tocEntries: [
        { index: 1, url: "/chapter/1" },
        { index: 2, url: "/chapter/2" },
      ],
      grabAllRemaining: false,
    },
    options: { includeCover: false }, startNumber: 1, totalToGrab: 3, chunkSize: 10,
  }, {
    dependencies: {
      ChapterCache: CacheMock,
      ScribbleFetcher: FetcherMock,
      classifyScribbleUrl: (_url) => ({ kind: "chapter", seriesId: "series-a" }),
      parseChapterDocument: (_document, url) => ({
        seriesId: "series-a", title: url, url, rawContentHtml: "body",
        nextUrl: url === "/chapter/3" ? null : `/chapter/${Number(url.slice(-1)) + 1}`,
      }),
      chunkChaptersIntoVolumes: (chapters) => [{ filename: "story.epub", chapters }],
      buildEpubBytes: async () => new Uint8Array([1]),
      sanitizeFilename: (name) => name,
    },
  });

  assert.deepEqual(fetched, ["/chapter/2", "/chapter/3"]);
  assert.equal(result.collectedCount, 3);
});

test("a failed volume delivery is not retried by the partial-volume error handler", async () => {
  let deliveries = 0;
  class CacheMock {
    async getNextUrlMapForSeries() { return new Map(); }
    async getChapterByUrl() { return null; }
    async getChapterById() { return null; }
    async saveChapter(chapter) { return chapter; }
  }
  class FetcherMock {
    constructor() { this.delayMs = 0; }
    async fetchDocument(url) { return { url }; }
    async clearNavigationHeaders() {}
  }

  await assert.rejects(runDownloadJob({
    state: {
      mode: "chapter", seriesId: "series-a", title: "Story", author: "Author",
      startUrl: "/chapter/1", tocEntries: [], grabAllRemaining: false,
    },
    options: { includeCover: false }, startNumber: 1, totalToGrab: 2, chunkSize: 2,
  }, {
    dependencies: {
      ChapterCache: CacheMock,
      ScribbleFetcher: FetcherMock,
      classifyScribbleUrl: () => ({ kind: "chapter", seriesId: "series-a" }),
      parseChapterDocument: (_document, url) => ({
        seriesId: "series-a", title: url, url, rawContentHtml: "body",
        nextUrl: url === "/chapter/1" ? "/chapter/2" : null,
      }),
      chunkChaptersIntoVolumes: (chapters) => [{ filename: "story.epub", chapters }],
      buildEpubBytes: async () => new Uint8Array([1]),
      sanitizeFilename: (name) => name,
    },
    onVolume: async () => {
      deliveries += 1;
      throw new Error("Download acknowledgement was lost.");
    },
  }), /Download acknowledgement was lost/);

  assert.equal(deliveries, 1);
});

test("chapter challenge failure reports the actionable error and packs already collected chapters", async () => {
  const emitted = [];
  const statuses = [];
  let cleared = 0;
  class ChallengeError extends Error {}
  class CacheMock {
    async getNextUrlMapForSeries() { return new Map(); }
    async getChapterByUrl(url) {
      return url === "/chapter/1"
        ? { title: "Cached chapter", url, rawContentHtml: "body", nextUrl: "/chapter/2" }
        : null;
    }
    async getChapterById() { return null; }
  }
  class FetcherMock {
    constructor() { this.delayMs = 2000; }
    async fetchDocument() { throw new ChallengeError("Verify your Scribble Hub session."); }
    async clearNavigationHeaders() { cleared += 1; }
  }
  await assert.rejects(runDownloadJob({
    state: {
      mode: "chapter", seriesId: "series-a", title: "Story", author: "Author",
      startUrl: "/chapter/1", tocEntries: [], grabAllRemaining: false,
    },
    options: { includeCover: false }, startNumber: 1, totalToGrab: 2, chunkSize: 2,
  }, {
    dependencies: {
      ChapterCache: CacheMock,
      ScribbleFetcher: FetcherMock,
      ChallengeBlockedError: ChallengeError,
      classifyScribbleUrl: () => ({ kind: "chapter", seriesId: "series-a", chapterId: "2" }),
      chunkChaptersIntoVolumes: (chapters) => [{
        bookTitle: "Story", filename: "partial.epub", volumeIndex: 1, chapters,
      }],
      buildEpubBytes: async () => new Uint8Array([2]),
    },
    onStatus: (status) => statuses.push(status),
    onVolume: async (_bytes, filename) => emitted.push(filename),
  }), /Verify your Scribble Hub session/);
  assert.deepEqual(emitted, ["partial.epub"]);
  assert.equal(statuses.at(-1).banner, "Verify your Scribble Hub session.");
  assert.equal(cleared, 1);
});

// The side panel predicts the EPUB count by chunking the whole selection at once, while the run
// flushes volumes as chapters arrive. Both must agree across splits, interludes, new-book titles,
// chapter-number resets and skips, or the panel's "Download N EPUBs" would be wrong.
test("the run produces the number of EPUBs the side panel predicts", async () => {
  const { chunkChaptersIntoVolumes } = await import("../../../extension/lib/epub.js");
  const { createChapterSkipMatcher } = await import("../../../extension/lib/run-controller.js");
  let seed = 12345;
  const random = (max) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor(seed / 65536) % max; // high bits: an LCG's low bits cycle
  };
  const special = [
    (n) => `Interlude – Side story ${n}`,
    (n) => `Book 2: Chapter 1`,
    (n) => `Chapter 1: A new start`,
    (n) => `Volume 3 – Prologue`,
    (n) => `Announcement! Update ${n}`,
    (n) => `Epilogue`,
  ];

  for (let scenario = 0; scenario < 80; scenario += 1) {
    const total = 15 + random(60);
    const tocEntries = Array.from({ length: total }, (_, index) => ({
      index: index + 1, title: `Chapter ${index + 1}: Story`, url: `/chapter/${index + 1}`,
      seriesId: "series-a", chapterId: String(index + 1),
    }));
    for (let n = random(5); n > 0; n -= 1) {
      const at = random(total);
      tocEntries[at].title = special[random(special.length)](at + 1);
    }
    const startIndex = random(Math.max(1, total - 5));
    const grab = 1 + random(total - startIndex);
    const chunkSize = 3 + random(15);
    const breakCount = random(4);
    const manualBreaks = [...new Set(Array.from({ length: breakCount }, () => 1 + random(grab + 5)))].sort((a, b) => a - b);
    const skipUrls = tocEntries.filter(() => random(6) === 0).map((entry) => entry.url);

    const selection = tocEntries.slice(startIndex, startIndex + grab);
    const isSkipped = createChapterSkipMatcher(tocEntries, skipUrls, "series-a");
    const predicted = chunkChaptersIntoVolumes(selection, {
      chunkSize, manualBreaks: manualBreaks.filter((cut) => cut <= grab),
    }).filter((volume) => volume.chapters.some((chapter) => !isSkipped(chapter))).length;

    class CacheMock {
      async getChapterByUrl(url) {
        const entry = tocEntries.find((candidate) => candidate.url === url);
        return entry ? { ...entry, rawContentHtml: `<p>${entry.title}</p>` } : null;
      }
      async getNextUrlMapForSeries() { return new Map(); }
      async saveChapter(chapter) { return chapter; }
    }
    class FetcherMock {
      async clearNavigationHeaders() {}
    }
    const result = await runDownloadJob({
      state: {
        mode: "series", seriesId: "series-a", seriesUrl: "/series", title: "Example", author: "Author",
        totalChapters: total, startBySeriesIndex: true, startUrl: tocEntries[startIndex].url, tocEntries,
        grabAllRemaining: false,
      },
      options: { includeCover: false },
      startNumber: startIndex + 1, totalToGrab: grab, chunkSize, delaySeconds: 0, manualBreaks, skipUrls,
    }, {
      dependencies: {
        ChapterCache: CacheMock, ScribbleFetcher: FetcherMock,
        buildEpubBytes: async () => new Uint8Array([1]),
      },
    });
    assert.equal(
      result.volumeCount, predicted,
      `scenario ${scenario}: total ${total}, start ${startIndex + 1}, grab ${grab}, chunk ${chunkSize}, breaks [${manualBreaks}], skips ${skipUrls.length}`,
    );
  }
});
