# Release And Self Update

## Summary

Every push to `main` builds a version-stamped `scribble-hub-to-epub.zip` GitHub Release, and the Side Panel **Update** button installs newer builds directly into your unpacked extension folder.

## Why it matters

- Avoids manual WSL-to-Windows folder syncing scripts when running Chrome on Windows.
- Keeps unpacked local installs up to date in a couple of clicks without manually downloading, extracting, and opening `chrome://extensions`.

## How it works

### Automated GitHub Actions release

On every push to `main` (or manual `workflow_dispatch`), `.github/workflows/release.yml`:

1. Syntax-checks the extension entrypoints and runs `npm test`.
2. Copies `extension/` into a staging directory and keeps the major and minor version from `extension/manifest.json`, stamps the patch as one more than the highest existing `v<major>.<minor>.*` tag, or 0 for a new minor (for example `"version": "0.2.24"`, then `"0.3.0"` after a minor bump), and adds a `build.json` provenance file. A minor or major release is made by changing the manifest version in a pull request; commit messages and PR titles do not affect it.
3. Packages `scribble-hub-to-epub.zip` with `manifest.json` at the archive root.
4. Publishes GitHub Release `v<major>.<minor>.<patch>` marked `--latest` on `Rayrn/scribble-epub`.

### 1-click in-place browser update

1. When the Side Panel opens, `checkLatestRelease()` sends an authenticated browser `fetch` to `https://github.com/Rayrn/scribble-epub/releases/latest` and inspects the redirected tag URL.
2. If the release tag is newer than `chrome.runtime.getManifest().version`, the header button highlights in amber (`Update v0.2.X`).
3. Clicking **Update** downloads `scribble-hub-to-epub.zip`, verifies every entry's CRC32 checksum in memory, writes updated files to your unpacked extension folder via Chrome's File System Access API, and triggers `chrome.runtime.reload()`.

> [!NOTE]
> The first update prompts once to select your unpacked extension folder and saves that `FileSystemDirectoryHandle` in `IndexedDB`.
> Hold **Shift** while clicking **Update** at any time to force a reinstall or choose a different folder.

## Where to start

- Control: `#updateExtBtn` (**Check for update**, shown as **Update vX.Y.Z** when a newer build exists) on the Options tab in `extension/sidepanel.html`.
- CI workflow: `.github/workflows/release.yml`.

## Dependencies

- Logged-in Chrome session for `github.com` (`Rayrn`) so private release redirects and zip assets can be fetched without embedding personal access tokens.
- Host permissions for `https://github.com/Rayrn/scribble-epub/*` and `https://*.githubusercontent.com/*` in `extension/manifest.json`.

---

<details>
<summary>Source Map</summary>

- [.github/workflows/release.yml](../../.github/workflows/release.yml) - CI test, version-stamping, zip packaging, and GitHub Release publisher.
- [extension/lib/updater.js](../../extension/lib/updater.js) - Release version checker, `FileSystemDirectoryHandle` storage, and in-place file writer.
- [extension/lib/zip.js](../../extension/lib/zip.js) - `unzipEntries()` CRC32-verified ZIP extractor using `DecompressionStream("deflate-raw")`.
- [extension/sidepanel.js](../../extension/sidepanel.js) - Startup update check and `#updateExtBtn` click/shift-click handler.

</details>

---

[Back to Features](README.md) | [Documentation Home](../README.md)
