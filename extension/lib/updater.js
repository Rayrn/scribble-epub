/**
 * Self-updater for local Developer Mode Chrome installation.
 * Checks the private GitHub repo's latest Release using the browser's existing GitHub session,
 * downloads `scribble-hub-to-epub.zip`, unpacks directly into the user's extension directory
 * via File System Access API (remembering the directory handle in IndexedDB), and reloads.
 */

import { unzipEntries } from "./zip.js";

export const GITHUB_REPO = "Rayrn/scribble-epub";
export const LATEST_RELEASE_URL = `https://github.com/${GITHUB_REPO}/releases/latest`;
export const LATEST_ZIP_URL = `https://github.com/${GITHUB_REPO}/releases/latest/download/scribble-hub-to-epub.zip`;

const HANDLE_DB_NAME = "scribble-to-epub-updater";
const HANDLE_STORE = "handles";
const INSTALL_DIR_KEY = "extensionInstallDir";

export function compareVersions(a, b) {
  const pa = String(a || "0")
    .replace(/^v/i, "")
    .split(".")
    .map((n) => parseInt(n, 10) || 0);
  const pb = String(b || "0")
    .replace(/^v/i, "")
    .split(".")
    .map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function openHandleDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(HANDLE_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(HANDLE_STORE)) {
        db.createObjectStore(HANDLE_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function getSavedDirHandle() {
  try {
    const db = await openHandleDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(HANDLE_STORE, "readonly");
      const req = tx.objectStore(HANDLE_STORE).get(INSTALL_DIR_KEY);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

async function saveDirHandle(handle) {
  const db = await openHandleDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(HANDLE_STORE, "readwrite");
    tx.objectStore(HANDLE_STORE).put(handle, INSTALL_DIR_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/**
 * Check GitHub Releases for the latest version tag using the browser's GitHub session.
 */
export async function checkLatestRelease() {
  const currentVersion = chrome.runtime.getManifest().version;
  const res = await fetch(LATEST_RELEASE_URL, {
    method: "GET",
    credentials: "include",
    cache: "no-store",
  });

  if (res.url.includes("/login")) {
    throw new Error(
      "Sign into github.com (Rayrn) in Chrome first so private release checks can authenticate."
    );
  }

  // When no releases exist yet, GitHub redirects /releases/latest -> /releases
  const tagMatch = res.url.match(/\/releases\/tag\/v?([0-9]+(?:\.[0-9]+)+)/i);
  if (!tagMatch) {
    if (res.status === 404) {
      throw new Error(
        "Could not access Rayrn/scribble-epub releases (ensure you're signed into GitHub as Rayrn)."
      );
    }
    return {
      currentVersion,
      latestVersion: null,
      updateAvailable: false,
      releaseUrl: res.url,
    };
  }

  const latestVersion = tagMatch[1];
  return {
    currentVersion,
    latestVersion,
    updateAvailable: compareVersions(latestVersion, currentVersion) > 0,
    releaseUrl: res.url,
  };
}

async function acquireExtensionDirHandle({ forcePrompt = false } = {}) {
  if (!forcePrompt) {
    const saved = await getSavedDirHandle();
    if (saved) {
      const perm = await saved.requestPermission({ mode: "readwrite" });
      if (perm === "granted") {
        return saved;
      }
    }
  }

  const picked = await window.showDirectoryPicker({
    id: "scribble-epub-install-dir",
    mode: "readwrite",
  });

  // Safety check: confirm the chosen folder actually looks like our extension directory
  let existingManifestText = null;
  try {
    const mfHandle = await picked.getFileHandle("manifest.json");
    const mfFile = await mfHandle.getFile();
    existingManifestText = await mfFile.text();
  } catch {
    throw new Error(
      "Selected folder does not contain manifest.json. Pick the unpacked extension folder Chrome is pointed at."
    );
  }

  const parsed = JSON.parse(existingManifestText);
  if (!String(parsed.name || "").toLowerCase().includes("scribble")) {
    throw new Error(
      `Refusing to overwrite unrelated extension folder ("${parsed.name || "unknown"}").`
    );
  }

  await saveDirHandle(picked);
  return picked;
}

async function writeEntriesToDirectory(rootDirHandle, entries) {
  for (const entry of entries) {
    const parts = entry.path.split("/").filter(Boolean);
    if (parts.length === 0) continue;

    let dir = rootDirHandle;
    for (let i = 0; i < parts.length - 1; i++) {
      dir = await dir.getDirectoryHandle(parts[i], { create: true });
    }

    const fileName = parts[parts.length - 1];
    const fileHandle = await dir.getFileHandle(fileName, { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(entry.bytes);
    await writable.close();
  }
}

/**
 * Download the latest release zip, verify its manifest & CRC32s, overwrite the unpacked
 * extension directory in place, and reload the extension.
 */
export async function downloadAndInstallLatestUpdate({ onStatus = null, forcePickFolder = false } = {}) {
  onStatus?.("Downloading latest release zip…");
  const res = await fetch(LATEST_ZIP_URL, {
    method: "GET",
    credentials: "include",
    cache: "no-store",
  });

  if (res.url.includes("/login") || !res.ok) {
    throw new Error(
      `Failed to download release zip (HTTP ${res.status}). Ensure you're signed into github.com as Rayrn.`
    );
  }

  const zipBytes = new Uint8Array(await res.arrayBuffer());
  onStatus?.("Verifying archive…");
  const entries = await unzipEntries(zipBytes);

  const manifestEntry = entries.find((e) => e.path === "manifest.json");
  if (!manifestEntry) {
    throw new Error("Downloaded zip did not contain manifest.json at its root.");
  }
  const newManifest = JSON.parse(new TextDecoder().decode(manifestEntry.bytes));

  onStatus?.("Select unpacked extension folder (first time only)…");
  const dirHandle = await acquireExtensionDirHandle({ forcePrompt: forcePickFolder });

  onStatus?.(`Writing v${newManifest.version} files…`);
  await writeEntriesToDirectory(dirHandle, entries);

  onStatus?.(`Updated to v${newManifest.version} — reloading…`);
  setTimeout(() => {
    chrome.runtime.reload();
  }, 350);

  return newManifest.version;
}
