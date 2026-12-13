# AGENTS.md

## Repo Brief

`scribble-epub` is a zero-dependency Manifest V3 Chrome Side Panel extension (`extension/`) written in vanilla ES modules.
It fetches Scribble Hub chapters chronologically from any starting point, caches raw HTML in `IndexedDB`, sanitises content into strict XHTML for ElevenReader TTS, and builds title-aware EPUB 3 (`+ NCX`) volumes around a 100-chapter default in memory.
Pushes to `main` trigger `.github/workflows/release.yml` to test, version-stamp (`<major>.<minor>.<patch>`, patch = next free number for that minor, restarting at 0), and publish `scribble-hub-to-epub.zip` to GitHub Releases.

## Read First

- [README.md](README.md)
- [Documentation home](docs/README.md)
- [Extension pipeline architecture](docs/architecture/extension-pipeline.md)
- [extension/manifest.json](extension/manifest.json)

## Working Rules

- Keep the runtime inside `extension/` free of third-party npm bundles unless explicitly requested; use standard Web APIs (`DOMParser`, `IndexedDB`, `CompressionStream`, `DecompressionStream`).
- Scope any `chrome.declarativeNetRequest` session rules strictly to `initiatorDomains: [extHost]` so normal user browsing on Scribble Hub is never altered.
- Never attempt to solve or bypass Cloudflare/anti-bot challenges; surface `ChallengeBlockedError` cleanly so the user can verify their browser tab and resume from `IndexedDB` cache.
- Preserve well-formed XML guarantees in `extension/lib/cleaner.js` and `extension/lib/epub.js`—every generated `.xhtml`, `.opf`, and `.ncx` file must pass strict XML parsing.
- Use signed Conventional Commits (`git commit -S`) and British English spelling in documentation, keeping one sentence per line.

## Commands

### Safe Checks

- `git status --short --branch` — inspect working-tree state and tracking branch.
- `git diff --check` — check for whitespace errors before staging or committing.
- `node --check extension/background.js && node --check extension/sidepanel.js && node --check extension/lib/updater.js` — syntax-check Chrome extension modules without writing files.
- `npm test` — run both test layers with coverage by default.
- `npm run test:unit` — test isolated modules and mocked dependencies under `test/unit/lib/`, mirroring `extension/lib/`.
- `npm run test:integration` — test extension lifecycle behaviour under `test/integration/`.
- `npm run test:coverage` — run both layers with coverage; use `node test/run.mjs --unit --coverage` or `--integration --coverage` to scope it.

### Service Commands

- No local server, watcher, or container commands are used in this repository; Chrome loads `extension/` directly as an unpacked Manifest V3 extension.

### Destructive Or Reset Commands

- `git push origin main` — triggers `.github/workflows/release.yml`, publishing a new `v<major>.<minor>.<patch>` GitHub Release and overwriting the `latest` release pointer on `Rayrn/scribble-epub`.
- `gh workflow run release.yml` — manually triggers the remote release pipeline and publishes a new GitHub Release asset.
- Side Panel **Update** button — overwrites files inside the user-selected unpacked extension directory via the File System Access API and reloads the extension.
- Side Panel **Clear Cache** button — permanently deletes cached `IndexedDB` chapters and series metadata for the selected story.

## Documentation Maintenance

When a significant feature, architecture, workflow, command, setup, troubleshooting, or limitation change is ready for PR, suggest re-running the docs-maintainer skill so `README.md`, `AGENTS.md`, and `docs/` stay in sync.
