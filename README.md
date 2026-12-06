# Scribble to EPUB

A lightweight, zero-dependency Chrome Side Panel extension tailored for exporting **Scribble Hub** web novels into **ElevenReader**-friendly **100-chapter EPUB 3** volumes—always ordered **Oldest → Newest** from any starting chapter.

## Key Features

- **Persistent Side Panel UI**: Stays open alongside Scribble Hub and never closes when switching tabs.
- **Start Anywhere, Always Oldest → Newest**:
  - **From any Chapter tab (fastest)**: Open the exact chapter you are up to on Scribble Hub, click **Sync Tab**, choose how many chapters to grab (`100`, `200`, `300`, or `All remaining`), and walk forward via each chapter's `Next` link—zero TOC pagination wait.
  - **From a Series page**: Start immediately from Chapter 1 / your *Continue Reading* bookmark, or load the full chapter list sorted strictly `Chapter 1 → Latest` and filter/pick any starting chapter.
- **Automatic 100-Chapter Bundling**: Emits each 100-chapter `.epub` volume as soon as that block finishes (`Series - Ch 0001-0100.epub`, `Ch 0101-0200.epub`, etc.) with proper EPUB 3 `nav.xhtml` + EPUB 2 `toc.ncx` chapter titles so ElevenReader recognises every chapter.
- **ElevenReader TTS Cleanup**:
  - Strips `.wi_authornotes` and `.wi_news` blocks.
  - Converts `***` / `===` / `---` ASCII dividers into silent `<hr />` scene breaks so TTS voices do not read punctuation aloud.
  - Flattens LitRPG HTML `<table>` stat boxes into natural spoken lines.
  - Deduplicates repeated leading chapter headings so titles are not read twice.
- **Local `IndexedDB` Chapter Cache**: Every fetched chapter is cached immediately. Interrupted runs resume instantly without re-fetching, and cached chapters can be re-bundled into new chunk sizes in under a second.
- **Polite Chained-Referer Fetching**: Sends chained `Referer` and `Sec-Fetch-*` navigation headers (scoped solely to this extension) with a configurable polite delay (default `7.5s`) between uncached pages.

## Loading Unpacked in Chrome (WSL2 / Windows)

1. If Chrome runs on Windows, mirror `extension/` to a local Windows folder (avoids Chrome UNC path quirks):
   ```bash
   ./sync-to-windows.sh
   ```
   *(Or load directly from `\\wsl.localhost\<Distro>\home\jackh\Github\scribble-epub\extension` if your Chrome build allows WSL paths.)*
2. In Chrome, open `chrome://extensions`.
3. Enable **Developer mode** (top right).
4. Click **Load unpacked** and select the `extension` folder (or the synced Windows folder printed by `./sync-to-windows.sh`).
5. Click the **Scribble to EPUB** icon in Chrome's toolbar to open the Side Panel on any Scribble Hub series or chapter page.

## Running Tests

```bash
npm test
```
