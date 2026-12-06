# Extension Pipeline

## Summary

The extension runs entirely inside Chrome's Side Panel context using vanilla ES modules and native Web Streams compression—requiring zero third-party runtime libraries or build bundlers.

## How it is structured

| Module | Responsibility |
| --- | --- |
| `extension/background.js` | Service worker that opens the Side Panel on toolbar click and clears `declarativeNetRequest` session rules if the panel closes. |
| `extension/sidepanel.js` | UI state machine managing active-tab sync, range controls, progress countdowns, volume downloads, and update checks. |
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
  Mode --> Loop["Next Chapter Step"]
  Loop --> CacheCheck["In IndexedDB Cache?"]
  CacheCheck -->|"Yes (0ms)"| Collect["Add to Current 100-Ch Batch"]
  CacheCheck -->|"No"| PoliteFetch["Wait 7.5s + Chained Referer Fetch"]
  PoliteFetch --> SaveCache["Save Raw HTML + nextUrl to IndexedDB"]
  SaveCache --> Collect
  Collect --> BatchFull["100 Chapters Collected (or End)?"]
  BatchFull -->|"No"| Loop
  BatchFull -->|"Yes"| Clean["Clean HTML -> Strict XHTML (cleaner.js)"]
  Clean --> Pack["Build EPUB 3 + NCX ZIP (epub.js + zip.js)"]
  Pack --> Download["Download Volume (.epub)"]
```

## Important decisions

- **Side Panel over Popup:** Chrome popups terminate as soon as focus leaves the popup window, which kills multi-minute downloads. A Manifest V3 Side Panel persists across tab switches while the batch runs.
- **Scoped `declarativeNetRequest` headers:** Fetching from `chrome-extension://<id>` normally omits `Referer` and sets cross-site `Sec-Fetch-*` headers, which Scribble Hub's Cloudflare rules block with `403`. `ScribbleFetcher` attaches chained `Referer` and same-origin navigation headers scoped strictly via `initiatorDomains` so normal tab browsing is untouched.
- **Store raw HTML, clean on pack:** Saving unmodified `#chp_raw` markup plus `nextUrl` in `IndexedDB` means users can toggle author notes or change volume chunk sizes later and re-pack instantaneously without re-fetching.
- **Dual EPUB 3 `nav.xhtml` + EPUB 2 `toc.ncx`:** Emitting both navigation formats alongside an uncompressed leading `mimetype` entry (`STORE` method `0`, zero extra-field bytes) ensures compatibility across ElevenReader, Apple Books, Calibre, and Kobo.

---

<details>
<summary>Source Map</summary>

- [extension/manifest.json](../../extension/manifest.json) - Manifest V3 permissions, host permissions, and Side Panel registration.
- [extension/background.js](../../extension/background.js) - Side Panel action behaviour and lifecycle port cleanup for DNR session rules.
- [extension/lib/scribblehub.js](../../extension/lib/scribblehub.js) - `ScribbleFetcher` header chaining, cookie sync, TOC AJAX fast path, and DOM parsers.
- [extension/lib/epub.js](../../extension/lib/epub.js) - OCF container structure, OPF metadata, `nav.xhtml`, and `toc.ncx` assembly.
- [extension/lib/zip.js](../../extension/lib/zip.js) - Binary ZIP construction and extraction with `deflate-raw` streams.

</details>

---

[Back to Architecture](README.md) | [Documentation Home](../README.md)
