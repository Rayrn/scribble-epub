# Common Issues

## Symptoms

- Batch stops mid-run with: *"Scribble Hub returned a security check (403)"*.
- Clicking **Update** shows *"Can't open this folder because it contains system files"*, *"Selected folder does not contain manifest.json"*, or *"Sign into github.com (Rayrn)"*.
- Clicking **Sync Tab** reports *"Active tab isn't on scribblehub.com"*.

## Common causes

- Cloudflare's `cf_clearance` session expired, or the polite request delay was lowered below Scribble Hub's threshold.
- The extension was extracted directly into a restricted root folder (`Downloads` or `Documents`), or the wrong folder was selected during the first update prompt.
- Chrome is signed out of `github.com` (or signed into a work account without access to `Rayrn/scribble-epub`).

## What to check

- Open the paused chapter URL in your regular Chrome tab to see whether Scribble Hub displays a browser check.
- Check the **Polite delay** setting under **ElevenReader Cleanup** (keep at `7.5` sec or higher if `403`s recur).
- Check `chrome://extensions` to confirm the exact subfolder path your unpacked extension is loaded from.

## What to do

### Fix a `403` / security-check pause without losing progress

1. Load any Scribble Hub page normally in your open Chrome tab so your session refreshes.
2. Any chapters already fetched before the pause were saved automatically to `IndexedDB` (and exported as a partial EPUB).
3. Click **Fetch & Download EPUBs** again—cached chapters skip in `0s` and fetching resumes cleanly from the first missing chapter.

### Fix self-update folder or login errors

- **Folder blocked or wrong directory chosen:** Move the unpacked extension into its own subfolder (e.g. `Documents\scribble-hub-to-epub`), reload it in `chrome://extensions`, then **Shift-click** **Update** in the Side Panel to pick the new folder.
- **GitHub auth error:** Sign in to `https://github.com` as `Rayrn` in Chrome and click **Update** again.

## Related documentation

- [Chrome And Scribblehub Constraints](../limitations/chrome-and-scribblehub-constraints.md)
- [Release And Self Update](../features/release-and-self-update.md)

---

<details>
<summary>Source Map</summary>

- [extension/lib/scribblehub.js](../../extension/lib/scribblehub.js) - `ChallengeBlockedError` and `detectSecurityChallenge()` detection logic.
- [extension/lib/updater.js](../../extension/lib/updater.js) - `checkLatestRelease()` login detection and `acquireExtensionDirHandle()` manifest safety check.
- [extension/sidepanel.js](../../extension/sidepanel.js) - Partial-volume export on error/stop and Shift-click folder re-selection.

</details>

---

[Back to Troubleshooting](README.md) | [Documentation Home](../README.md)
