/**
 * Offscreen runner: owns the background run and its status. Side panels and the service worker
 * ask it directly with one-shot messages, so its state never needs mirroring or restoring.
 */
import { runDownloadJob } from "./lib/run-controller.js";

const IDLE_REPORT_MS = 30000;
// Held for a whole run; side panels take it for updates and chapter-list loads.
const OPERATION_LOCK = "scribble-epub-operation";

let activeController = null;
let activeStatus = { running: false, volumes: [] };
// Download requests the service worker has not answered yet.
let pendingDownloads = 0;

function createAbortError() {
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}

/** Send a one-way message; nobody may be listening (for example, no side panel is open). */
function notify(message) {
  chrome.runtime.sendMessage(message).catch(() => {});
}

function publishStatus(status = {}) {
  activeStatus = { ...activeStatus, ...status };
  notify({ type: "RUNNER_STATUS", status: activeStatus });
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  switch (message?.type) {
    case "RUNNER_START": {
      if (activeController) {
        sendResponse({ error: "A background download is already running." });
        return false;
      }
      const controller = new AbortController();
      activeController = controller;
      navigator.locks.request(OPERATION_LOCK, { ifAvailable: true }, (lock) => {
        if (!lock) {
          activeController = null;
          sendResponse({ error: "An update or chapter-list load is in progress. Try again when it finishes." });
          notify({ type: "RUNNER_IDLE" });
          return undefined;
        }
        const run = start(message.config || {}, controller);
        sendResponse({ ok: true, status: activeStatus });
        return run;
      });
      return true;
    }
    case "RUNNER_STOP":
      activeController?.abort();
      sendResponse({ ok: true });
      return false;
    case "RUNNER_GET_STATUS":
      sendResponse({ ...activeStatus, downloadsPending: pendingDownloads > 0 });
      return false;
    case "RUNNER_CLEAR_VOLUMES":
      clearVolumes();
      sendResponse({ ok: true });
      return false;
    default:
      return false;
  }
});

/** Ask the service worker to download an EPUB, cancelling it if the run stopped meanwhile. */
async function download(url, filename, signal) {
  if (signal.aborted) throw createAbortError();
  pendingDownloads += 1;
  const request = chrome.runtime.sendMessage({ type: "DOWNLOAD", url, filename, saveAs: false });
  // A download ID that arrives after Stop is cancelled rather than left running. This document
  // must stay open until then, so it reports itself idle only once every request has settled.
  request.then((result) => {
    if (signal.aborted && Number.isInteger(result?.downloadId)) {
      notify({ type: "CANCEL_DOWNLOAD", downloadId: result.downloadId });
    }
  }, () => {}).finally(() => {
    pendingDownloads -= 1;
    if (!activeController && pendingDownloads === 0) notify({ type: "RUNNER_IDLE" });
  });
  // Stop ends the run at once instead of waiting for the browser to answer.
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(createAbortError());
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const result = await Promise.race([request, aborted]);
    if (result?.error) throw new Error(result.error);
    return result?.downloadId;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function start(config, controller) {
  activeStatus = {
    running: true,
    countText: "0 / Preparing…",
    detail: "Preparing background download…",
    progressPercent: 0,
    eta: "",
    wait: "",
    waitVisible: false,
    banner: "",
    bannerKind: "info",
    volumes: activeStatus.volumes || [],
    context: { runId: `${Date.now()}-${Math.random().toString(36).slice(2)}`, ...config },
  };
  publishStatus();
  try {
    await runDownloadJob(config, {
      signal: controller.signal,
      onStatus: (status) => publishStatus(status),
      onVolume: async (bytes, filename) => {
        const blobUrl = URL.createObjectURL(new Blob([bytes], { type: "application/epub+zip" }));
        activeStatus.volumes = [...(activeStatus.volumes || []), { filename, url: blobUrl }];
        publishStatus();
        await download(blobUrl, filename, controller.signal);
      },
    });
  } catch {
    // The run controller publishes the actionable error in status.
  } finally {
    activeController = null;
    publishStatus({ running: false, waitVisible: false, wait: "" });
    if (pendingDownloads === 0) notify({ type: "RUNNER_IDLE" });
  }
}

function clearVolumes() {
  for (const volume of activeStatus.volumes || []) URL.revokeObjectURL(volume.url);
  activeStatus.volumes = [];
  publishStatus();
}

// While idle, remind the service worker so it can close this document once no panel needs it.
setInterval(() => {
  if (!activeController && pendingDownloads === 0) notify({ type: "RUNNER_IDLE" });
}, IDLE_REPORT_MS);
