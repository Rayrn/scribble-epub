# Extension Pipeline

## Summary

The extension uses vanilla ES modules and native Web Streams compression, with the Side Panel for controls and a standalone offscreen runner that owns any active download run and its status.

## How it is structured

| Module | Responsibility |
| --- | --- |
| `extension/background.js` | Service worker that opens the Side Panel, opens and closes the offscreen runner, owns privileged browser API calls, and sets the toolbar run badge. |
| `extension/offscreen.html` / `extension/offscreen.js` | Standalone Offscreen API entry point that runs downloads and answers status, stop, and volume-clearing requests. |
| `extension/sidepanel.js` | Side Panel UI for story selection, run settings, status, cache management, and re-packing cached chapters. |
| `extension/lib/run-controller.js` | Single chapter-fetch, cache, progress, and EPUB-generation pipeline used by the offscreen runner. |
| `extension/lib/runner-panel-state.js` | Run-transition and story-scoped cache state helpers used by the Side Panel. |
| `extension/lib/scribblehub.js` | URL parser, Series/Chapter DOM extractors, oldest-first TOC normaliser, and rate-limited `ScribbleFetcher`. |
| `extension/lib/cache.js` | `IndexedDB` wrapper storing `series` metadata and raw `chapters` keyed by `seriesId:chapterId` and indexed by URL. |
| `extension/lib/cleaner.js` | Sanitises raw Scribble Hub HTML for ElevenReader TTS and serialises guaranteed well-formed XHTML. |
| `extension/lib/epub.js` | Splits chapter lists into `N`-chapter volumes and generates EPUB 3 (`content.opf`, `nav.xhtml`) + EPUB 2 (`toc.ncx`) packages. |
| `extension/lib/zip.js` | Pure JS ZIP writer (`ZipArchive`) and reader (`unzipEntries`) built on `CompressionStream` / `DecompressionStream` (`deflate-raw`) and IEEE CRC32. |
| `extension/lib/updater.js` | Checks GitHub Releases and applies in-place updates via `showDirectoryPicker`. |

## How it works

```mermaid
flowchart TD
  Tab["Active Scribble Hub Tab"] -->|"chrome.scripting.executeScript"| Sync["Parse Series or Chapter DOM"]
  Sync --> Mode["Choose Start Chapter (Oldest -> Newest)"]
  Mode --> Start["Side Panel sends run settings"]
  Start --> Worker["Service worker opens the offscreen runner"]
  Worker --> Runner["offscreen.js runs run-controller.js"]
  Runner --> Loop["Next Chapter Step"]
  Loop --> CacheCheck["In IndexedDB Cache?"]
  CacheCheck -->|"Yes (0ms)"| Collect["Add to Current 100-Ch Batch"]
  CacheCheck -->|"No"| PoliteFetch["Wait 7.5s + Chained Referer Fetch"]
  PoliteFetch --> SaveCache["Save Raw HTML + nextUrl to IndexedDB"]
  SaveCache --> Collect
  Collect --> BatchFull["Near volume target or title boundary?"]
  BatchFull -->|"No"| Loop
  BatchFull -->|"Yes"| Clean["Clean HTML -> Strict XHTML (cleaner.js)"]
  Clean --> Pack["Build EPUB 3 + NCX ZIP (epub.js + zip.js)"]
  Pack --> Download["Offscreen Blob URL -> service worker download"]
```

## Important decisions

- **Offscreen run lifetime:** The Side Panel sends settings to the service worker, which opens a standalone Offscreen API document and hands the run to it. The document invokes the one `run-controller.js` pipeline without loading Side Panel UI code. Closing the Side Panel therefore leaves an active run intact; reopening it asks the runner for its current status, and the service worker marks the toolbar icon with `RUN` while work continues.
- **One owner for run state:** The offscreen runner holds the run's status, settings, and generated EPUB links in memory and is the only place they live. The Side Panel and service worker talk to it with one-shot `chrome.runtime.sendMessage` requests and receive its status broadcasts, so nothing has to be mirrored, persisted, or replayed when the service worker restarts. When it is idle, the runner reports so periodically, and the service worker closes it once no Side Panel is open.
- **One operation at a time:** Background runs, chapter-list loads, manual URL loads, and extension updates share one Web Lock (`scribble-epub-operation`), because they share the scoped request headers and Scribble Hub's rate limit. The runner holds it for a whole run, and each Side Panel operation takes it without waiting, so a second operation is refused with a message instead of queueing. Chrome releases the lock when its holder closes, so a closed panel or runner can never leave it stuck.
- **Single browser API owner:** The service worker performs downloads, cookie synchronisation, and `declarativeNetRequest` updates for both visible and offscreen fetches because Chrome exposes only `runtime` messaging APIs inside Offscreen documents.
- **Run boundary:** Closing the Side Panel is safe, while closing Chrome or reloading the extension ends the in-memory run. Fetched chapters remain in `IndexedDB` and can be selected again after reopening.
- **Scoped `declarativeNetRequest` headers:** Fetching from `chrome-extension://<id>` normally omits `Referer` and sets cross-site `Sec-Fetch-*` headers, which Scribble Hub's Cloudflare rules block with `403`. `ScribbleFetcher` attaches chained `Referer` and same-origin navigation headers scoped strictly via `initiatorDomains` so normal tab browsing is untouched.
- **Store raw HTML, clean on pack:** Saving unmodified `#chp_raw` markup plus `nextUrl` in `IndexedDB` means users can toggle author notes or change volume chunk sizes later and re-pack instantaneously without re-fetching.
- **Title-aware volume boundaries:** Volumes target the configured chapter count, prefer nearby interludes and chapter-number resets, and never exceed the target by more than the title-search window. Users can auto-discover and edit split positions before fetching; edited positions define volumes at any size, and the runner holds automatic splitting until the next edited position is reached.
- **Dual EPUB 3 `nav.xhtml` + EPUB 2 `toc.ncx`:** Emitting both navigation formats alongside an uncompressed leading `mimetype` entry (`STORE` method `0`, zero extra-field bytes) ensures compatibility across ElevenReader, Apple Books, Calibre, and Kobo.

---

<details>
<summary>Source Map</summary>

- [extension/manifest.json](../../extension/manifest.json) - Manifest V3 permissions, host permissions, and Side Panel registration.
- [extension/background.js](../../extension/background.js) - Offscreen document lifecycle, service-worker API bridge, toolbar badge, and downloads.
- [extension/offscreen.html](../../extension/offscreen.html) - Static entry point required by the Offscreen API.
- [extension/offscreen.js](../../extension/offscreen.js) - Offscreen runner, its run status, and its message handlers.
- [extension/lib/run-controller.js](../../extension/lib/run-controller.js) - UI-independent chapter fetch and EPUB job pipeline.
- [extension/lib/runner-panel-state.js](../../extension/lib/runner-panel-state.js) - Run transition and story-scoped cache state handling.
- [extension/lib/scribblehub.js](../../extension/lib/scribblehub.js) - `ScribbleFetcher` header chaining, cookie sync, TOC AJAX fast path, and DOM parsers.
- [extension/lib/epub.js](../../extension/lib/epub.js) - OCF container structure, OPF metadata, `nav.xhtml`, and `toc.ncx` assembly.
- [extension/lib/zip.js](../../extension/lib/zip.js) - Binary ZIP construction and extraction with `deflate-raw` streams.

</details>

---

[Back to Architecture](README.md) | [Documentation Home](../README.md)
