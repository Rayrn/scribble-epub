# Chapter Fetching And Bundling

## Summary

Fetches Scribble Hub chapters strictly **oldest to newest** from any starting point, cleans the HTML for text-to-speech playback, caches raw chapters locally, and emits EPUB 3 volumes around the configured chapter count.

## Why it matters

- Scribble Hub lists chapters newest-first (`15` per page), which makes scraping long series slow and error-prone.
- Raw web-novel HTML includes author promos, ASCII dividers (`***`, `===`), and LitRPG `<table>` stat boxes that sound awkward in **ElevenReader**.
- Streaming out each volume as it finishes lets you import Volume 1 and start listening while later volumes finish downloading.
- Title-aware dividers prefer nearby interludes and new-book chapter resets, including chapter numbers written as words.
  The default target is 100 chapters; the title search checks up to 10 chapters before or after that point.
- Choose **Auto-discover split points** to get editable suggestions, then edit the comma-separated chapter positions before starting the run. The full chapter list is loaded first if it is not already loaded, without changing the chosen start chapter.
- Edited split positions can be any distance apart. Positions after the end of the grab are ignored, and chapters after the last edited position are split automatically.
- Leave the field empty to use automatic title-aware splitting during fetch and re-pack.
- Skip unwanted chapters by selecting them from the list or using **Find announcements**, which also loads the chapter list when needed. Skipped chapters are still cached, but are left out of new and re-packed EPUBs.
- Each story remembers its own skip selection, and changes made in one Side Panel window appear in any other open on the same story.
- The skip list marks where each EPUB in the current grab starts, using the edited split positions or the automatic suggestions.

## How it works

### Two ways to pick your starting chapter

| Mode | Best when | Behaviour |
| --- | --- | --- |
| **Chapter Tab** | You are mid-series (e.g. Chapter 214) | Reads the open chapter tab immediately for free, then walks forward chronologically via each page's `a.btn-next` link without loading TOC pages. |
| **Series Page** | Starting at Chapter 1 or browsing the full list | Offers instant **Chapter 1** / **Continue Reading** quick-start chips, or loads the full TOC normalised to `Chapter 1 → Latest`. |

> [!TIP]
> If you already know which chapter you want to start from on an 800-chapter story, open that chapter directly in Chrome and click **Sync Tab**.
> Walking forward via `Next` skips crawling 50+ TOC pages altogether.

### ElevenReader TTS cleanup

Each chapter is sanitised into strict XHTML (`OEBPS/chapters/ch-NNNN.xhtml`) with configurable toggles:

- **Strip author notes:** Removes `.wi_authornotes`, `.wi_news`, and avatar blocks.
- **Silent scene breaks:** Converts decorative punctuation lines (`***`, `* * *`, `===`, `---`) into `<hr />` elements so TTS pauses naturally instead of reading symbol names aloud.
- **Spoken stat tables:** Flattens LitRPG `<table>` rows into `<blockquote class="stat-block">` key-value lines (`Strength: 24`) so voices pause cleanly between stats.
- **Heading deduplication:** Strips leading paragraphs inside `#chp_raw` when they repeat the chapter title verbatim, preventing ElevenReader from reading titles twice.

### Resumable `IndexedDB` cache

- Every fetched chapter is stored raw in `IndexedDB` (`scribble-to-epub-cache`) before cleaning.
- Cached chapters load in `0ms` with zero network traffic if a run is stopped and resumed.
- **Re-pack All Cached Chapters** rebuilds volumes in under a second when you change `Per EPUB` chunk size or toggle cleanup options.
- **Start** and **Re-pack** use the settings shown when you click them; later edits apply to the next run.
- **Export, import or clear specific chapters** manages the currently open series' cache; Export writes only the ticked chapters (the file name ends in `-partial` when that is a subset), or every cached chapter when none are ticked. Imports validate and merge chapter records, replacing matching chapter IDs after confirmation.
- Cache exports are versioned JSON files that can move chapter data between extension installations.
- **Clear All** deletes all cached chapters and metadata for the currently open series.

## Where to start

- Click the toolbar icon to open `extension/sidepanel.html`.
- Set **Start Ch. #**, **Chapters to grab** (`100`, `200`, `300`, `500`, or `All remaining`), and **Per EPUB** (default `100`).
- Optionally auto-discover split points and edit the suggested positions.
- Optionally open **Skip chapters from EPUBs** to remove announcements or other selected chapters from generated volumes.
- Click **Fetch & Download EPUBs**.

The run continues if you close the Side Panel. The toolbar icon shows `RUN` while it is active; click the icon again to reopen the panel and see its current progress or stop it.

Closing Chrome or reloading the extension ends the active run, but chapters already fetched remain in the local cache for a later resume.

## Dependencies

- Chrome 120+ (`sidePanel`, `offscreen`, `declarativeNetRequest`, `scripting`, `downloads`, `CompressionStream`).
- Active browser access to `www.scribblehub.com`.

---

<details>
<summary>Source Map</summary>

- [extension/sidepanel.js](../../extension/sidepanel.js) - Side Panel controls, story sync, status display, and cache re-packing.
- [extension/lib/run-controller.js](../../extension/lib/run-controller.js) - Shared UI-independent chapter fetch and EPUB bundling pipeline.
- [extension/offscreen.js](../../extension/offscreen.js) - Runs chapter jobs after the Side Panel closes.
- [extension/lib/scribblehub.js](../../extension/lib/scribblehub.js) - URL classifier, Series/Chapter DOM parsers, oldest-first TOC normaliser, and polite chained-`Referer` fetcher.
- [extension/lib/cleaner.js](../../extension/lib/cleaner.js) - ElevenReader HTML cleaner and strict XHTML serialiser.
- [extension/lib/epub.js](../../extension/lib/epub.js) - title-aware volume chunker and EPUB 3 + NCX builder.
- [extension/lib/cache.js](../../extension/lib/cache.js) - `IndexedDB` persistence for series metadata and raw chapters.

</details>

---

[Back to Features](README.md) | [Documentation Home](../README.md)
