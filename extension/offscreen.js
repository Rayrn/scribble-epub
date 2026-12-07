import { runDownloadJob } from "./lib/run-controller.js";

let port;
let portReady = false;
let activeController = null;
let closing = false;
let reconnectTimer = null;
const requestPrefix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
let requestId = 0;
let activeStatus = { running: false, volumes: [] };
const pendingDownloads = new Map();
const abandonedDownloadIds = new Set();
const queuedMessages = [];

function createAbortError() {
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}

function connect() {
  if (closing) return;
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  port = chrome.runtime.connect({ name: "background-runner" });
  portReady = true;
  port.onMessage.addListener((message) => {
    if (message?.type === "DOWNLOAD_RESULT") {
      const pending = pendingDownloads.get(message.requestId);
      if (!pending) {
        if (abandonedDownloadIds.delete(message.requestId) && Number.isInteger(message.downloadId)) {
          send({ type: "CANCEL_DOWNLOAD", downloadId: message.downloadId }, true);
        }
        return;
      }
      pendingDownloads.delete(message.requestId);
      clearTimeout(pending.timeout);
      if (message.error) pending.reject(new Error(message.error));
      else pending.resolve(message.downloadId);
    } else if (message?.type === "GET_RUNNER_STATUS") {
      publishStatus();
    } else if (message?.type === "START_RUN") {
      start(message.config, message.context);
    } else if (message?.type === "STOP_RUN") {
      activeController?.abort();
    } else if (message?.type === "CLEAR_VOLUMES") {
      clearVolumes();
    }
  });
  port.onDisconnect.addListener(() => {
    portReady = false;
    scheduleReconnect();
  });
  while (portReady && queuedMessages.length) {
    try {
      port.postMessage(queuedMessages[0]);
      queuedMessages.shift();
    } catch {
      portReady = false;
      scheduleReconnect();
    }
  }
}

function send(message, queue = false) {
  if (!portReady) {
    if (queue) queuedMessages.push(message);
    return false;
  }
  try {
    port.postMessage(message);
    return true;
  } catch {
    portReady = false;
    if (queue) queuedMessages.push(message);
    scheduleReconnect();
    return false;
  }
}

function scheduleReconnect() {
  if (closing || reconnectTimer !== null) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, 250);
}

function publishStatus(status = {}) {
  activeStatus = { ...activeStatus, ...status };
  send({ type: "RUNNER_STATUS", status: activeStatus });
}

async function download(url, filename, saveAs = false, signal) {
  const id = `${requestPrefix}-${++requestId}`;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }
    const abandon = () => {
      const pending = pendingDownloads.get(id);
      if (!pending) return;
      pendingDownloads.delete(id);
      clearTimeout(pending.timeout);
      const queuedIndex = queuedMessages.findIndex((message) => message.type === "DOWNLOAD" && message.requestId === id);
      if (queuedIndex >= 0) queuedMessages.splice(queuedIndex, 1);
      else abandonedDownloadIds.add(id);
      reject(createAbortError());
    };
    const timeout = setTimeout(() => {
      if (!pendingDownloads.has(id)) return;
      pendingDownloads.delete(id);
      signal?.removeEventListener("abort", abandon);
      const queuedIndex = queuedMessages.findIndex((message) => message.type === "DOWNLOAD" && message.requestId === id);
      if (queuedIndex >= 0) queuedMessages.splice(queuedIndex, 1);
      else abandonedDownloadIds.add(id);
      reject(new Error("The browser download request timed out."));
    }, 120000);
    pendingDownloads.set(id, {
      resolve: (downloadId) => { signal?.removeEventListener("abort", abandon); resolve(downloadId); },
      reject: (error) => { signal?.removeEventListener("abort", abandon); reject(error); },
      timeout,
    });
    signal?.addEventListener("abort", abandon, { once: true });
    if (!send({ type: "DOWNLOAD", requestId: id, url, filename, saveAs }, true)) return;
  });
}

async function start(config, context) {
  if (activeController) return;
  activeController = new AbortController();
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
    context,
  };
  publishStatus();
  try {
    await runDownloadJob(config, {
      signal: activeController.signal,
      onStatus: (status) => publishStatus(status),
      onVolume: async (bytes, filename) => {
        const blobUrl = URL.createObjectURL(new Blob([bytes], { type: "application/epub+zip" }));
        activeStatus.volumes = [...(activeStatus.volumes || []), { filename, url: blobUrl }];
        publishStatus();
        await download(blobUrl, filename, false, activeController.signal);
      },
    });
  } catch {
    // The run controller publishes the actionable error in status.
  } finally {
    activeController = null;
    publishStatus({ running: false, waitVisible: false, wait: "" });
  }
}

function clearVolumes() {
  for (const volume of activeStatus.volumes || []) URL.revokeObjectURL(volume.url);
  activeStatus.volumes = [];
  publishStatus();
  send({ type: "VOLUMES_CLEARED" }, true);
}

window.addEventListener("pagehide", () => {
  closing = true;
  for (const pending of pendingDownloads.values()) {
    clearTimeout(pending.timeout);
    pending.reject(new Error("The background download runner closed."));
  }
  pendingDownloads.clear();
  abandonedDownloadIds.clear();
});

connect();
