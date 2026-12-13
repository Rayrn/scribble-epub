import assert from "node:assert/strict";
import test from "node:test";
import {
  ScribbleFetcher, detectSecurityChallenge, classifyScribbleUrl,
  extractChapterNumberFromTitle, normalizeTocOldestFirst,
  parseChapterDocument, parseSeriesDocument, parseTocEntriesFromDoc,
} from "../../../extension/lib/scribblehub.js";
import { parseMiniHtml } from "../helpers/mini-dom.js";

test("classifyScribbleUrl parses series and chapter URLs accurately", () => {
  const s = classifyScribbleUrl(
    "https://www.scribblehub.com/series/411747/rebirth-of-the-nephilim/?toc=2#comment"
  );
  assert.equal(s.kind, "series");
  assert.equal(s.seriesId, "411747");
  assert.equal(s.slug, "rebirth-of-the-nephilim");
  assert.equal(
    s.canonicalUrl,
    "https://www.scribblehub.com/series/411747/rebirth-of-the-nephilim/"
  );

  const c = classifyScribbleUrl(
    "https://www.scribblehub.com/read/411747-rebirth-of-the-nephilim/chapter/411755/"
  );
  assert.equal(c.kind, "chapter");
  assert.equal(c.seriesId, "411747");
  assert.equal(c.chapterId, "411755");
  assert.equal(
    c.inferredSeriesUrl,
    "https://www.scribblehub.com/series/411747/rebirth-of-the-nephilim/"
  );

  assert.equal(classifyScribbleUrl("https://example.com/foo").kind, "other");
  assert.equal(classifyScribbleUrl("not a URL").kind, "other");
  assert.equal(classifyScribbleUrl("https://scribblehub.com/account/").kind, "other");
  assert.equal(extractChapterNumberFromTitle("Chapter 3.5: The Return"), 3.5);
  assert.equal(extractChapterNumberFromTitle("Chapter Sixty-Nine — Carve-Out"), 69);
  assert.equal(extractChapterNumberFromTitle("Chapter One Hundred and Five: New Book"), 105);
  assert.equal(extractChapterNumberFromTitle("Chapter One Hundred and Twenty-Five: New Book"), 125);
  assert.equal(extractChapterNumberFromTitle("Chapter One Hundred and Twenty Five: New Book"), 125);
  assert.equal(extractChapterNumberFromTitle("Chapter Nine Hundred and Ninety-Nine: Finale"), 999);
  assert.equal(extractChapterNumberFromTitle("Chapter One Thousand and Twenty-Five: New Arc"), 1025);
  assert.equal(extractChapterNumberFromTitle("Chapter One Thousand Two Hundred and Thirty-Five: New Arc"), 1235);
  assert.equal(extractChapterNumberFromTitle("Interlude: No number"), null);
});

test("Scribble Hub URL and TOC helpers handle malformed, singleton, and first-chapter cases", () => {
  assert.equal(classifyScribbleUrl(null).kind, "other");
  assert.equal(classifyScribbleUrl("https://[broken-url").kind, "other");
  assert.deepEqual(parseTocEntriesFromDoc(parseMiniHtml(
    `<a class="toc_a" href="/read/411747-story/chapter/1/">Chapter 1</a>`,
  ), "https://[broken-base"), []);
  assert.deepEqual(normalizeTocOldestFirst([]), []);
  assert.deepEqual(normalizeTocOldestFirst([{ url: "only", title: "Only" }])[0].index, 1);

  const newest = [
    { url: "https://www.scribblehub.com/read/story/chapter/2/", chapterId: "2", title: "Interlude" },
    { url: "https://www.scribblehub.com/read/story/chapter/1/", chapterId: "1", title: "Interlude" },
  ];
  assert.equal(normalizeTocOldestFirst(newest, newest[1].url)[0].url, newest[1].url);
  assert.equal(normalizeTocOldestFirst([...newest].reverse(), newest[1].url)[0].url, newest[1].url);
  assert.equal(normalizeTocOldestFirst([
    { url: "a", chapterId: "20", title: "Interlude" },
    { url: "b", chapterId: "10", title: "Announcement" },
  ])[0].chapterId, "10");
});

test("parse chapter pages and TOC entries while ignoring unrelated or disabled links", () => {
  const seriesUrl = "https://www.scribblehub.com/series/411747/story/";
  const chapterUrl = "https://www.scribblehub.com/read/411747-story/chapter/1002/";
  const doc = parseMiniHtml(`
    <ol class="toc_ol">
      <li class="toc_w" order="2"><a class="toc_a" href="/read/411747-story/chapter/1002/">Chapter 2: Second</a></li>
      <li class="toc_w" order="1"><a class="toc_a" href="/read/411747-story/chapter/1001/">Chapter 1: First</a></li>
      <li><a class="toc_a" href="https://example.com/chapter/3/">Off-site</a></li>
      <li><a class="toc_a">Missing URL</a></li>
    </ol>
    <div class="chapter-title"> Chapter 2: Second </div>
    <div class="chp_byauthor">
      <a href="/series/411747/story/">Example Story</a>
      <a href="/profile/author/">Example Author</a>
    </div>
    <div class="fic_row"><p>First paragraph.</p><p>Second paragraph.</p></div>
    <a class="btn-next" href="/read/411747-story/chapter/1003/">Next</a>
    <a class="btn-prev disabled" href="/read/411747-story/chapter/1001/">Previous</a>
  `);

  const toc = parseTocEntriesFromDoc(doc, seriesUrl);
  assert.deepEqual(toc.map(({ url, order }) => ({ url, order })), [
    { url: "https://www.scribblehub.com/read/411747-story/chapter/1002/", order: 2 },
    { url: "https://www.scribblehub.com/read/411747-story/chapter/1001/", order: 1 },
  ]);

  const chapter = parseChapterDocument(doc, chapterUrl);
  assert.equal(chapter.title, "Chapter 2: Second");
  assert.equal(chapter.seriesId, "411747");
  assert.equal(chapter.seriesTitle, "Example Story");
  assert.equal(chapter.seriesUrl, seriesUrl);
  assert.equal(chapter.author, "Example Author");
  assert.equal(chapter.wordCount, 3);
  assert.match(chapter.rawContentHtml, /First paragraph/);
  assert.equal(chapter.nextUrl, "https://www.scribblehub.com/read/411747-story/chapter/1003/");
  assert.equal(chapter.prevUrl, null);
});

test("security challenge detection distinguishes story pages from challenge pages", () => {
  assert.equal(detectSecurityChallenge(parseMiniHtml("<title>Just a moment...</title>")), true);
  assert.equal(detectSecurityChallenge(parseMiniHtml('<div id="challenge-running"></div>')), true);
  assert.equal(detectSecurityChallenge(parseMiniHtml('<div class="fic_title">A story</div>')), false);
  assert.equal(detectSecurityChallenge(parseMiniHtml('<div id="chp_raw">Chapter text</div>'), 403), true);
});

test("parseSeriesDocument extracts cover, genres, chapter count, and reading links", () => {
  const seriesUrl = "https://www.scribblehub.com/series/411747/story/";
  const doc = parseMiniHtml(`
    <div class="fic_title">Example Story</div>
    <span class="auth_name_fic">Example Author</span>
    <div class="fic_image"><img src="/images/cover.jpg"></div>
    <span class="cnt_toc">1,234</span>
    <div class="wi_fic_genre"><a class="fic_genre">Fantasy</a><a class="fic_genre">LitRPG</a></div>
    <div class="read_buttons">
      <a href="/read/411747-story/chapter/1001/">Start Reading</a>
      <a href="/read/411747-story/chapter/1234/">Reading</a>
    </div>
  `);

  const series = parseSeriesDocument(doc, seriesUrl);
  assert.equal(series.seriesId, "411747");
  assert.equal(series.seriesUrl, seriesUrl);
  assert.equal(series.title, "Example Story");
  assert.equal(series.author, "Example Author");
  assert.equal(series.coverUrl, "https://www.scribblehub.com/images/cover.jpg");
  assert.equal(series.totalChapters, 1234);
  assert.deepEqual(series.genres, ["Fantasy", "LitRPG"]);
  assert.equal(series.firstChapterUrl, "https://www.scribblehub.com/read/411747-story/chapter/1001/");
  assert.equal(series.continueChapterUrl, "https://www.scribblehub.com/read/411747-story/chapter/1234/");
});

test("series parsing uses fallback metadata and removes collapsed description controls", () => {
  const pageUrl = "https://www.scribblehub.com/series/411747/story/";
  const doc = parseMiniHtml(`
    <title>Untitled | Scribble Hub</title>
    <input id="mypostid" value="411747">
    <span id="chpcounter" value="8"></span>
    <div class="wi_fic_desc">A long description <span class="dots">...</span><span class="testhide"> with details</span><a class="morelink">More</a></div>
    <ol><li class="toc_w" order="1"><a class="toc_a" href="/read/411747-story/chapter/1/">Chapter 1: First</a></li></ol>
    <div class="read_buttons"><a href="/read/411747-story/chapter/2/">Continue reading</a></div>
  `);
  const series = parseSeriesDocument(doc, pageUrl);
  assert.equal(series.seriesId, "411747");
  assert.equal(series.title, "Untitled");
  assert.equal(series.author, "Unknown Author");
  assert.equal(series.totalChapters, 8);
  assert.equal(series.description, "A long description  with details");
  assert.equal(series.firstChapterUrl, null, "an incomplete TOC cannot establish the series' first chapter");
  assert.equal(series.continueChapterLabel, "Continue reading");
  assert.equal(series.genres.length, 0);
  const chapterPage = parseSeriesDocument(parseMiniHtml("<title>Story page</title>"),
    "https://www.scribblehub.com/read/411747-story/chapter/1/");
  assert.equal(chapterPage.seriesUrl, "https://www.scribblehub.com/read/411747-story/chapter/1/");
  assert.equal(chapterPage.title, "Story page");
});

test("series parsing does not infer the series start from a new book's Chapter One", () => {
  const seriesUrl = "https://www.scribblehub.com/series/411747/story/";
  const doc = parseMiniHtml(`<span class="cnt_toc">4</span><ol class="toc_ol">
    <li class="toc_w" order="1"><a class="toc_a" href="/read/411747-story/chapter/1004/">Chapter One: New Book</a></li>
    <li class="toc_w" order="2"><a class="toc_a" href="/read/411747-story/chapter/1003/">Chapter Eighty-Eight: Previous Book</a></li>
  </ol>`);

  const series = parseSeriesDocument(doc, seriesUrl);

  assert.equal(series.firstChapterUrl, null);
});

test("chapter parsing falls back to headings and navigation text while skipping invalid targets", () => {
  const pageUrl = "https://www.scribblehub.com/read/411747-story/chapter/1002/";
  const chapter = parseChapterDocument(parseMiniHtml(`
    <h1>  Chapter 2: Fallback title  </h1>
    <a class="chp-release" href="/series/411747/story/"> Example Story </a>
    <span class="auth_name_fic">  Example   Author </span>
    <div class="fic_row"><p>Only words here</p></div>
    <div class="prenext"><a href="#">Next</a><a href="javascript:void(0)">Next</a><a href="/read/411747-story/chapter/1003/">Next</a></div>
  `), pageUrl);
  assert.equal(chapter.title, "Chapter 2: Fallback title");
  assert.equal(chapter.seriesTitle, "Example Story");
  assert.equal(chapter.author, "Example Author");
  assert.equal(chapter.wordCount, 3);
  assert.equal(chapter.nextUrl, "https://www.scribblehub.com/read/411747-story/chapter/1003/");
  assert.equal(chapter.prevUrl, null);

  const empty = parseChapterDocument(parseMiniHtml("<p>No chapter markers</p>"), pageUrl);
  assert.equal(empty.title, "Chapter 1002");
  assert.equal(empty.rawContentHtml, "");
  assert.equal(empty.wordCount, 0);

  const badSeriesLink = parseChapterDocument(parseMiniHtml(
    `<div class="chp_byauthor"><a href="https://[broken">Bad story link</a></div>`,
  ), pageUrl);
  assert.equal(badSeriesLink.seriesUrl, "https://www.scribblehub.com/series/411747/story/");
});

test("normalizeTocOldestFirst flips Scribble Hub reverse-chronological TOCs to oldest-first", () => {
  // Mirrors the exact newest-to-oldest issue from the screenshot (Ch 510 -> 509 -> 508 -> 507)
  const newestFirst = [
    {
      url: "https://www.scribblehub.com/read/411747-rebirth/chapter/90510/",
      chapterId: "90510",
      title: "Chapter 510: Meet and Greet",
      order: null,
    },
    {
      url: "https://www.scribblehub.com/read/411747-rebirth/chapter/90509/",
      chapterId: "90509",
      title: "Chapter 509: Falling into Rhythm",
      order: null,
    },
    {
      url: "https://www.scribblehub.com/read/411747-rebirth/chapter/90508/",
      chapterId: "90508",
      title: "Chapter 508: Family Forge",
      order: null,
    },
    {
      url: "https://www.scribblehub.com/read/411747-rebirth/chapter/90507/",
      chapterId: "90507",
      title: "Chapter 507: Philosophy and Iced Tea",
      order: null,
    },
  ];

  const sorted = normalizeTocOldestFirst(newestFirst);
  assert.deepEqual(
    sorted.map((e) => e.title),
    [
      "Chapter 507: Philosophy and Iced Tea",
      "Chapter 508: Family Forge",
      "Chapter 509: Falling into Rhythm",
      "Chapter 510: Meet and Greet",
    ]
  );
  assert.equal(sorted[0].index, 1);
  assert.equal(sorted[3].index, 4);
  assert.equal(extractChapterNumberFromTitle(sorted[0].title), 507);
});

test("normalizeTocOldestFirst uses chronological chapter IDs across title resets", () => {
  const sorted = normalizeTocOldestFirst([
    { url: "new-book-chapter-2", chapterId: "1002", title: "Chapter Two: New Start" },
    { url: "old-book-chapter-88", chapterId: "1001", title: "Chapter Eighty-Eight: Finale" },
  ]);

  assert.deepEqual(sorted.map(({ url, index }) => [url, index]), [
    ["old-book-chapter-88", 1],
    ["new-book-chapter-2", 2],
  ]);
});

test("normalizeTocOldestFirst uses explicit order and deduplicates chapter URLs", () => {
  const newestFirst = [
    { url: "chapter-3", title: "Chapter 3", order: 3 },
    { url: "chapter-1", title: "Chapter 1", order: 1 },
    { url: "chapter-2", title: "Chapter 2", order: 2 },
    { url: "chapter-2", title: "Duplicate", order: 0 },
  ];

  const sorted = normalizeTocOldestFirst(newestFirst);
  assert.deepEqual(sorted.map(({ url, index }) => [url, index]), [
    ["chapter-1", 1],
    ["chapter-2", 2],
    ["chapter-3", 3],
  ]);
});
test("parseSeriesDocument and resolveSeriesChapterByIndex jump to true Chapter 1 instead of page 1 bottom", async () => {
  // Simulate a 32-chapter series where page 1 only lists the 15 newest chapters (32 down to 18)
  // and the logged-in button says "Reading" rather than "Read".
  const page1Links = Array.from({ length: 15 }, (_, i) => {
    const chNum = 32 - i;
    return `<li class="toc_w" order="${chNum}"><a class="toc_a" href="https://www.scribblehub.com/read/411747-rebirth/chapter/${1000 + chNum}/">Chapter ${chNum}</a></li>`;
  }).join("");

  const seriesHtml = `
    <div class="fic_title">Rebirth of the Nephilim</div>
    <span class="auth_name_fic">Author</span>
    <span class="cnt_toc">32</span>
    <div class="read_buttons">
      <a href="https://www.scribblehub.com/read/411747-rebirth/chapter/1025/">Reading</a>
    </div>
    <ol class="toc_ol">${page1Links}</ol>
  `;

  const page1Doc = parseMiniHtml(seriesHtml);
  const parsed = parseSeriesDocument(page1Doc, "https://www.scribblehub.com/series/411747/rebirth/");

  // Must NOT mistake Chapter 18 (bottom of page 1) or "Reading" bookmark for firstChapterUrl!
  assert.equal(parsed.firstChapterUrl, null);
  assert.equal(
    parsed.continueChapterUrl,
    "https://www.scribblehub.com/read/411747-rebirth/chapter/1025/"
  );

  // Stub fetchDocument on ScribbleFetcher to verify it jumps directly to ?toc=3 (single request!) for Chapter 1
  const requestedUrls = [];
  const fetcher = new ScribbleFetcher();
  fetcher.fetchDocument = async (url) => {
    requestedUrls.push(url);
    assert.equal(url, "https://www.scribblehub.com/series/411747/rebirth/?toc=3");
    return parseMiniHtml(`
      <ol class="toc_ol">
        <li class="toc_w" order="2"><a class="toc_a" href="https://www.scribblehub.com/read/411747-rebirth/chapter/1002/">Chapter 2</a></li>
        <li class="toc_w" order="1"><a class="toc_a" href="https://www.scribblehub.com/read/411747-rebirth/chapter/1001/">Chapter 1: Beginning</a></li>
      </ol>
    `);
  };

  const ch1 = await fetcher.resolveSeriesChapterByIndex({
    seriesUrl: "https://www.scribblehub.com/series/411747/rebirth/",
    totalChapters: 32,
    targetIndex: 1,
    initialDoc: page1Doc,
  });

  assert.equal(requestedUrls.length, 1);
  assert.equal(ch1.url, "https://www.scribblehub.com/read/411747-rebirth/chapter/1001/");
  assert.equal(ch1.title, "Chapter 1: Beginning");
});

test("chapter resolver uses TOC chronology across reset chapter titles", async () => {
  const baseUrl = "https://www.scribblehub.com/series/411747/story/";
  const requested = [];
  const fetcher = new ScribbleFetcher();
  fetcher.fetchDocument = async (url) => {
    requested.push(url);
    return parseMiniHtml(`<ol class="toc_ol">
      <li class="toc_w" order="2"><a class="toc_a" href="/read/411747-story/chapter/1002/">Chapter One</a></li>
      <li class="toc_w" order="1"><a class="toc_a" href="/read/411747-story/chapter/1001/">Chapter One: Beginning</a></li>
    </ol>`);
  };
  const newestFirstPage = parseMiniHtml(`<span class="cnt_toc">4</span><ol class="toc_ol">
    <li class="toc_w" order="1"><a class="toc_a" href="/read/411747-story/chapter/1004/">Chapter Two: New Book</a></li>
    <li class="toc_w" order="2"><a class="toc_a" href="/read/411747-story/chapter/1003/">Chapter One: New Book</a></li>
  </ol>`);

  const firstChapter = await fetcher.resolveSeriesChapterByIndex({
    seriesUrl: baseUrl,
    totalChapters: 4,
    targetIndex: 1,
    initialDoc: newestFirstPage,
  });

  assert.deepEqual(requested, [`${baseUrl}?toc=2`]);
  assert.equal(firstChapter.chapterId, "1001");
  assert.equal(firstChapter.title, "Chapter One: Beginning");
});

test("chapter resolver uses global order metadata when the cached total is stale", async () => {
  const baseUrl = "https://www.scribblehub.com/series/411747/story/";
  const requests = [];
  const fetcher = new ScribbleFetcher();
  fetcher.fetchDocument = async (url) => {
    requests.push(url);
    return parseMiniHtml("<p>Unexpected TOC request</p>");
  };
  const newestFirstPage = parseMiniHtml(`<span class="cnt_toc">50</span><ol class="toc_ol">
    ${Array.from({ length: 15 }, (_, index) => {
      const chapter = 51 - index;
      return `<li class="toc_w" order="${chapter}"><a class="toc_a" href="/read/411747-story/chapter/${1000 + chapter}/">Chapter ${chapter}</a></li>`;
    }).join("")}
  </ol>`);

  const chapter40 = await fetcher.resolveSeriesChapterByIndex({
    seriesUrl: baseUrl,
    totalChapters: 50,
    targetIndex: 40,
    initialDoc: newestFirstPage,
  });

  assert.deepEqual(requests, []);
  assert.equal(chapter40.chapterId, "1040");
  assert.equal(chapter40.order, 40);
});

test("chapter resolver clamps a stale target to the refreshed newest-first TOC edge", async () => {
  const baseUrl = "https://www.scribblehub.com/series/411747/story/";
  const requests = [];
  const fetcher = new ScribbleFetcher();
  fetcher.fetchDocument = async (url) => {
    requests.push(url);
    return parseMiniHtml("<p>Unexpected TOC request</p>");
  };
  const newestFirstPage = parseMiniHtml(`<ol class="toc_ol">
    ${Array.from({ length: 15 }, (_, index) => {
      const chapter = 45 - index;
      return `<li class="toc_w" order="${chapter}"><a class="toc_a" href="/read/411747-story/chapter/${1000 + chapter}/">Chapter ${chapter}</a></li>`;
    }).join("")}
  </ol>`);

  const chapter = await fetcher.resolveSeriesChapterByIndex({
    seriesUrl: baseUrl,
    totalChapters: 50,
    targetIndex: 50,
    initialDoc: newestFirstPage,
  });

  assert.deepEqual(requests, []);
  assert.equal(chapter.chapterId, "1045");
  assert.equal(chapter.order, 45);
  assert.equal(chapter.index, 45);
});

test("chapter resolver uses chapter IDs when reset titles contradict list direction", async () => {
  const baseUrl = "https://www.scribblehub.com/series/411747/story/";
  const requested = [];
  const fetcher = new ScribbleFetcher();
  fetcher.fetchDocument = async (url) => {
    requested.push(url);
    return parseMiniHtml(`<ol class="toc_ol">
      <li><a class="toc_a" href="/read/411747-story/chapter/1002/">Chapter Two</a></li>
      <li><a class="toc_a" href="/read/411747-story/chapter/1001/">Chapter One: Beginning</a></li>
    </ol>`);
  };
  const newestFirstPage = parseMiniHtml(`<span class="cnt_toc">4</span><ol class="toc_ol">
    <li><a class="toc_a" href="/read/411747-story/chapter/1004/">Chapter Two: New Book</a></li>
    <li><a class="toc_a" href="/read/411747-story/chapter/1003/">Chapter Eighty-Eight: Previous Book Finale</a></li>
  </ol>`);

  const firstChapter = await fetcher.resolveSeriesChapterByIndex({
    seriesUrl: baseUrl,
    totalChapters: 4,
    targetIndex: 1,
    initialDoc: newestFirstPage,
  });

  assert.deepEqual(requested, [`${baseUrl}?toc=2`]);
  assert.equal(firstChapter.chapterId, "1001");
});

test("full TOC pagination follows chained referers and reports completion", async () => {
  const baseUrl = "https://www.scribblehub.com/series/411747/rebirth/";
  const requested = [];
  const progress = [];
  const fetcher = new ScribbleFetcher();
  fetcher.fetchDocument = async (url, options) => {
    requested.push({ url, referer: options.referer });
    if (url.endsWith("?toc=2")) {
      return parseMiniHtml(`<ol class="toc_ol">
        <li class="toc_w"><a class="toc_a" href="/read/411747-story/chapter/1002/">Chapter 2: Start</a></li>
        <li class="toc_w"><a class="toc_a" href="/read/411747-story/chapter/1001/">Chapter 1: Beginning</a></li>
      </ol>`);
    }
    throw new Error(`Unexpected request: ${url}`);
  };
  const initialDoc = parseMiniHtml(`<span class="cnt_toc">4</span><ol class="toc_ol">
    <li class="toc_w"><a class="toc_a" href="/read/411747-story/chapter/1004/">Chapter 4: End</a></li>
    <li class="toc_w"><a class="toc_a" href="/read/411747-story/chapter/1003/">Chapter 3: Middle</a></li>
  </ol>`);

  const entries = await fetcher.fetchSeriesTocOldestFirst({
    seriesMeta: { seriesUrl: baseUrl, seriesId: "411747", totalChapters: 4 },
    initialDoc,
    onProgress: (item) => progress.push(item),
  });

  assert.deepEqual(requested, [{ url: `${baseUrl}?toc=2`, referer: baseUrl }]);
  assert.deepEqual(entries.map(({ title, index }) => [title, index]), [
    ["Chapter 1: Beginning", 1],
    ["Chapter 2: Start", 2],
    ["Chapter 3: Middle", 3],
    ["Chapter 4: End", 4],
  ]);
  assert.equal(progress.at(-1).phase, "done");
  assert.equal(progress.at(-1).loaded, 4);
});

test("full TOC pagination stops when aborted before fetching the next page", async () => {
  const abort = new AbortController();
  abort.abort();
  const fetcher = new ScribbleFetcher();
  fetcher.fetchDocument = async () => assert.fail("Aborted pagination must not fetch another page");
  const initialDoc = parseMiniHtml(`<span class="cnt_toc">2</span><ol class="toc_ol">
    <li class="toc_w"><a class="toc_a" href="/read/411747-story/chapter/1001/">Chapter 1</a></li>
  </ol>`);

  await assert.rejects(fetcher.fetchSeriesTocOldestFirst({
    seriesMeta: { seriesUrl: "https://www.scribblehub.com/series/411747/rebirth/", totalChapters: 2 },
    initialDoc,
    signal: abort.signal,
  }), { name: "AbortError" });
});

test("chapter resolver handles complete pages, empty TOCs, and shifted page order", async () => {
  const baseUrl = "https://www.scribblehub.com/series/411747/story/";
  const fetcher = new ScribbleFetcher();
  const complete = parseMiniHtml(`<ol class="toc_ol">
    <li class="toc_w" order="2"><a class="toc_a" href="/read/411747-story/chapter/1002/">Chapter 2</a></li>
    <li class="toc_w" order="1"><a class="toc_a" href="/read/411747-story/chapter/1001/">Chapter 1</a></li>
  </ol>`);
  const first = await fetcher.resolveSeriesChapterByIndex({
    seriesUrl: baseUrl, totalChapters: 2, targetIndex: 2, initialDoc: complete,
  });
  assert.equal(first.title, "Chapter 2");
  assert.equal(first.index, 2);

  await assert.rejects(fetcher.resolveSeriesChapterByIndex({
    seriesUrl: baseUrl, initialDoc: parseMiniHtml("<p>no TOC</p>"),
  }), /Could not find any Table of Contents/);

  const requests = [];
  fetcher.fetchDocument = async (url) => {
    requests.push(url);
    if (url.endsWith("?toc=4")) {
      return parseMiniHtml(`<ol class="toc_ol">
        <li class="toc_w" order="3"><a class="toc_a" href="/read/411747-story/chapter/9003/">Chapter 3</a></li>
        <li class="toc_w" order="2"><a class="toc_a" href="/read/411747-story/chapter/9002/">Chapter 2</a></li>
      </ol>`);
    }
    return parseMiniHtml(`<ol class="toc_ol">
      <li class="toc_w" order="1"><a class="toc_a" href="/read/411747-story/chapter/9001/">Chapter 1</a></li>
    </ol>`);
  };
  const page1 = parseMiniHtml(`<ol class="toc_ol">${Array.from({ length: 15 }, (_, index) => {
    const chapter = 50 - index;
    return `<li class="toc_w" order="${chapter}"><a class="toc_a" href="/read/411747-story/chapter/${8000 + chapter}/">Chapter ${chapter}</a></li>`;
  }).join("")}</ol>`);
  const shifted = await fetcher.resolveSeriesChapterByIndex({
    seriesUrl: baseUrl, totalChapters: 50, targetIndex: 1, initialDoc: page1,
  });
  assert.equal(shifted.title, "Chapter 1");
  assert.deepEqual(requests, [`${baseUrl}?toc=4`, `${baseUrl}?toc=5`]);
});

test("chapter resolver fetches page one when no document is supplied and rejects an unverifiable oldest result", async () => {
  const baseUrl = "https://www.scribblehub.com/series/411747/story/";
  const fetcher = new ScribbleFetcher();
  const requests = [];
  fetcher.fetchDocument = async (url) => {
    requests.push(url);
    if (url === baseUrl) {
      return parseMiniHtml(`<ol class="toc_ol">${Array.from({ length: 15 }, (_, index) => {
        const chapter = 30 - index;
        return `<li class="toc_w"><a class="toc_a" href="/read/411747-story/chapter/${5000 + chapter}/">Chapter ${chapter}</a></li>`;
      }).join("")}</ol>`);
    }
    return parseMiniHtml(`<ol class="toc_ol">
      <li class="toc_w"><a class="toc_a" href="/read/411747-story/chapter/5002/">Chapter 2</a></li>
    </ol>`);
  };
  await assert.rejects(fetcher.resolveSeriesChapterByIndex({
    seriesUrl: baseUrl, totalChapters: 30, targetIndex: 1,
  }), /Could not verify the oldest chapter/);
  assert.equal(requests[0], baseUrl);
});

test("full TOC resolver uses active-tab AJAX when it returns all chapters", async () => {
  const pageUrl = "https://www.scribblehub.com/series/411747/story/";
  const pageHtml = `<ol class="toc_ol">
    <li class="toc_w" order="2"><a class="toc_a" href="/read/411747-story/chapter/1002/">Chapter 2</a></li>
    <li class="toc_w" order="1"><a class="toc_a" href="/read/411747-story/chapter/1001/">Chapter 1</a></li>
  </ol>`;
  const oldChrome = globalThis.chrome;
  const oldParser = globalThis.DOMParser;
  const oldFetch = globalThis.fetch;
  let ajaxRequest;
  try {
    globalThis.chrome = { scripting: {
      executeScript: async ({ target, func, args }) => {
        assert.equal(target.tabId, 4);
        return [{ result: await func(...args) }];
      },
    } };
    globalThis.DOMParser = class {
      parseFromString(html) { return parseMiniHtml(html); }
    };
    globalThis.fetch = async (url, options) => {
      ajaxRequest = { url, options };
      return { ok: true, text: async () => pageHtml };
    };
    const progress = [];
    const entries = await new ScribbleFetcher().fetchSeriesTocOldestFirst({
      seriesMeta: { seriesUrl: pageUrl, seriesId: "411747", totalChapters: 2 },
      tabId: 4,
      onProgress: (value) => progress.push(value),
    });
    assert.equal(entries[0].title, "Chapter 1");
    assert.equal(progress[0].phase, "ajax");
    assert.equal(progress.at(-1).phase, "done");
    assert.equal(ajaxRequest.url, "https://www.scribblehub.com/wp-admin/admin-ajax.php");
    assert.match(ajaxRequest.options.body, /mypostid=411747/);
    assert.equal(ajaxRequest.options.method, "POST");
  } finally {
    if (oldChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = oldChrome;
    if (oldParser === undefined) delete globalThis.DOMParser;
    else globalThis.DOMParser = oldParser;
    if (oldFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = oldFetch;
  }
});

test("full TOC AJAX failures fall back to page-one fetch and chained pagination", async () => {
  const pageUrl = "https://www.scribblehub.com/series/411747/story/";
  const page1 = parseMiniHtml(`<span class="cnt_toc">1</span><ol class="toc_ol">
    <li class="toc_w"><a class="toc_a" href="/read/411747-story/chapter/1001/">Chapter 1</a></li>
  </ol>`);
  const oldChrome = globalThis.chrome;
  try {
    globalThis.chrome = { scripting: { executeScript: async () => { throw new Error("tab unavailable"); } } };
    const fetcher = new ScribbleFetcher();
    const requests = [];
    fetcher.fetchDocument = async (url, options) => {
      requests.push({ url, referer: options.referer });
      return page1;
    };
    const entries = await fetcher.fetchSeriesTocOldestFirst({
      seriesMeta: { seriesUrl: pageUrl, seriesId: "411747", totalChapters: 1 },
      tabId: 4,
    });
    assert.equal(entries.length, 1);
    assert.deepEqual(requests, [{ url: pageUrl, referer: "https://www.scribblehub.com/" }]);
  } finally {
    if (oldChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = oldChrome;
  }
});
