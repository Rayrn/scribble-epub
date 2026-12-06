# Chrome And Scribblehub Constraints

## Summary

Three external platform rules govern how fast uncached chapters can be fetched and how local self-updates access files.

## Why this matters

Understanding these constraints upfront avoids accidental `403` rate-limit blocks on Scribble Hub and prevents folder-permission errors during in-place updates.

## What it affects

### 1. Polite `7.5s` delay on uncached chapters

- Scribble Hub enforces Cloudflare rate limiting and blocks rapid sequential requests.
- Uncached chapters default to a `7.5s` (+ small random jitter) pause between requests, meaning a fresh 100-chapter volume takes **~12.5 minutes** to fetch the first time.
- Lowering the delay aggressively in the UI increases the risk of a temporary `403` or `429` challenge.

### 2. Chrome blocks root `Downloads` and `Documents` in `showDirectoryPicker`

- Chromium's File System Access API blocks write access to top-level user directories (`Downloads`, `Documents`, `Desktop`, and home directory roots).
- If the extension is unpacked directly into one of those root folders, the **Update** button cannot obtain a `readwrite` handle to overwrite files in place.

### 3. Private GitHub Release check requires an active GitHub login

- Because `Rayrn/scribble-epub` is a private repository and no personal access token is bundled in the extension, `updater.js` relies on Chrome's existing `github.com` session cookies.
- When signed out of GitHub (or signed into a different account), automatic update checks cannot see releases on `Rayrn/scribble-epub`.

## Ways to work with it

- **Start from your current chapter tab:** Avoid crawling dozens of TOC pages on long stories by syncing directly from the chapter you are reading.
- **Unpack into a dedicated subfolder:** Extract `scribble-hub-to-epub.zip` into a subfolder such as `Documents\scribble-hub-to-epub` so Chrome grants `readwrite` access cleanly.
- **Rely on `IndexedDB` cache:** Already-fetched chapters bypass the `7.5s` delay completely (`0ms`).

---

<details>
<summary>Source Map</summary>

- [extension/lib/scribblehub.js](../../extension/lib/scribblehub.js) - `DEFAULT_DELAY_MS`, polite slot timer, and `detectSecurityChallenge()`.
- [extension/lib/updater.js](../../extension/lib/updater.js) - `acquireExtensionDirHandle()` and authenticated `checkLatestRelease()` check.

</details>

---

[Back to Limitations](README.md) | [Documentation Home](../README.md)
