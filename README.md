# Scribble Hub to EPUB

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE) [![Build & Release Extension](https://github.com/Rayrn/scribble-epub/actions/workflows/release.yml/badge.svg?branch=main)](https://github.com/Rayrn/scribble-epub/actions/workflows/release.yml) [![Release](https://img.shields.io/github/v/release/Rayrn/scribble-epub?label=Release)](https://github.com/Rayrn/scribble-epub/releases/latest)

A zero-dependency Chrome Side Panel extension that exports **Scribble Hub** stories into **EPUB 3** volumes, ordered **oldest to newest** and cleaned for **ElevenReader** text-to-speech playback.

## Purpose

Importing serialised web novels into ElevenReader one chapter at a time is tedious, while generic web-to-EPUB tools often scrape Scribble Hub backwards or trip Cloudflare rate limits.

This extension runs alongside your normal Chrome session to solve three things cleanly:

- **Start anywhere, read chronologically:** Walk forward from whichever chapter tab you have open, or pick a starting chapter from an oldest-first table of contents.
- **Ready for ElevenReader:** Emits `.epub` volumes of about 100 chapters, preferring nearby book starts and interludes as split points.
  Offers editable split positions and announcement skipping, plus native chapter navigation, stripped author notes, silent scene breaks instead of `***` spam, and flattened LitRPG stat tables.
- **Resumable by default:** Caches every fetched chapter locally in `IndexedDB` so interrupted runs resume instantly and re-packing costs zero network requests.

## Quick Install (Chrome)

1. Download `scribble-hub-to-epub.zip` from the [Latest Release](https://github.com/Rayrn/scribble-epub/releases/latest).
2. Extract it into a dedicated folder, such as `D:\chrome-custom\scribblehub-to-epub`.
3. Open `chrome://extensions`, toggle **Developer mode** on, click **Load unpacked**, and select that folder.
4. Open any Scribble Hub story or chapter, click the **Scribble Hub to EPUB** toolbar icon, and click **Fetch & Download EPUBs**.

> [!IMPORTANT]
> Use a dedicated folder like the example above; do not extract directly into the root of `Downloads` or `Documents`.
> Chrome blocks write access to those top-level system folders, which prevents the 1-click **Update** button from updating files in place.

## Local Development

No build step or `npm install` is required to hack on the extension locally—point **Load unpacked** directly at [extension/](extension).

Run the automated test suite (Node.js 24+ and Python 3 required for ZIP CRC and strict XML verification):

```bash
npm test
```

`npm test` runs unit and integration tests with coverage by default.
The test runner also accepts layer and coverage flags directly:

```bash
node test/run.mjs --unit
node test/run.mjs --integration
node test/run.mjs --coverage
node test/run.mjs --unit --coverage
```

Tests are organised by scope.
`test/unit/lib/` mirrors `extension/lib/` and covers isolated module behaviour, including state transitions and async cache hydration with mocked cache reads.
`test/integration/` covers the background, offscreen, and side panel entry points, plus reconnecting panel port behaviour.
The `npm run test:unit`, `npm run test:integration`, and `npm run test:coverage` commands are shortcuts to the same runner.

Syntax-check the extension entrypoints without mutating any files:

```bash
node --check extension/background.js
node --check extension/sidepanel.js
node --check extension/lib/reconnecting-port.js
node --check extension/lib/run-controller.js
node --check extension/lib/updater.js
```

## Documentation

- [Documentation home](docs/README.md) — guided reading order and full page index.
- [Features](docs/features/README.md) — chapter fetching, ElevenReader cleanup, 100-chapter bundling, and 1-click self-updates.
- [Architecture](docs/architecture/README.md) — module data flow, zero-dependency ZIP/EPUB design, and Cloudflare header strategy.
- [Limitations](docs/limitations/README.md) — rate-limiting pace, folder-picker restrictions, and private GitHub session requirements.
- [Troubleshooting](docs/troubleshooting/README.md) — fixes for `403` security pauses, update permission errors, and TOC loading.

## Useful Links

- [Latest GitHub Release](https://github.com/Rayrn/scribble-epub/releases/latest)
- [GitHub Actions Release Workflow](.github/workflows/release.yml)
