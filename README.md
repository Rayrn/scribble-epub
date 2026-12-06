# Scribble Hub to EPUB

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
- **1-Click In-Place Self-Update**: Every push to `main` builds a versioned `scribble-hub-to-epub.zip` GitHub Release. Clicking **Update** in the Side Panel downloads the latest zip using your browser's GitHub session, writes updated files straight into your unpacked extension folder, and reloads the extension automatically.
- **Local `IndexedDB` Chapter Cache**: Every fetched chapter is cached immediately. Interrupted runs resume instantly without re-fetching, and cached chapters can be re-bundled into new chunk sizes in under a second.

## Installing in Chrome

1. Download `scribble-hub-to-epub.zip` from the [Latest Release](https://github.com/Rayrn/scribble-epub/releases/latest) and extract it to a dedicated subfolder on your machine (for example `Documents\scribble-hub-to-epub`—avoid placing loose files directly in the root of `Downloads` or `Documents` so Chrome allows future in-place updates).
2. In Chrome, open `chrome://extensions` and enable **Developer mode** (top right).
3. Click **Load unpacked** and select that extracted `scribble-hub-to-epub` folder.
4. Click the **Scribble Hub to EPUB** icon in Chrome's toolbar to open the Side Panel.
5. For future updates: click **Update** in the Side Panel header (the first update prompts once for your extracted extension folder and remembers it thereafter).

## Running Tests

```bash
npm test
```
