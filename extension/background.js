import { RUN_CONFIG_KEYS, RUN_STATE_KEYS } from "./lib/run-context.js";

const DNR_RULE_ID = 7701;

let runnerPort = null;
const sidePanelPorts = new Set();
let runnerStatus = {
  running: false,
  volumes: [],
};
let pendingRunnerStart = false;
let pendingRunnerStartDispatched = false;
let pendingRunnerStartToken = null;
let startingRunnerRequestToken = null;
let runnerStartToken = 0;
const queueRunnerLifecycle = createSerialQueue();
let restoringRunnerStatus = null;
let runnerStatusRevision = 0;
// A Stop or volume clear requested while the runner is unreachable is kept in
// session storage so it survives a service-worker restart and is replayed.
const runnerStop = createSessionFlag("backgroundRunnerStopPending");
const runnerVolumeClear = createSessionFlag("backgroundRunnerVolumeClearPending", {
  onRestored: (pending) => { if (pending) createRunnerVolumeClearBarrier(); },
});
let runnerVolumeClearBarrier = null;
let resolveRunnerVolumeClearBarrier = null;
let updateLockState = null;
let restoringUpdateLock = null;
let updateLockStateRestored = false;
let updateLockStateRevision = 0;
const queueUpdateLockMutation = createSerialQueue();
let hasFreshRunnerStatus = false;
let lastStatusPersistAt = 0;
let actionBadgeKey = null;

/** Run async operations one at a time, continuing after failures. */
function createSerialQueue() {
  let tail = Promise.resolve();
  return (operation) => {
    const result = tail.then(operation, operation);
    tail = result.catch(() => {});
    return result;
  };
}

/**
 * A boolean persisted in session storage. Local changes bump the revision so a
 * slower storage read that started earlier cannot overwrite them.
 */
function createSessionFlag(key, { onRestored = () => {} } = {}) {
  const flag = {
    value: false,
    restored: false,
    restoring: null,
    revision: 0,
    async restore() {
      if (!flag.restored && !flag.restoring) {
        const revision = flag.revision;
        flag.restoring = chrome.storage.session.get(key)
          .then((stored) => {
            if (revision !== flag.revision) return;
            flag.value = stored[key] === true;
            flag.restored = true;
            onRestored(flag.value);
          })
          .finally(() => {
            flag.restoring = null;
          });
      }
      if (flag.restoring) await flag.restoring;
    },
    async set(value) {
      flag.revision += 1;
      flag.value = value;
      flag.restored = true;
      await chrome.storage.session.set({ [key]: value });
    },
  };
  return flag;
}

async function enableSidePanelOnActionClick() {
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  } catch (err) {
    console.warn("Failed to set sidePanel behavior:", err);
  }
}

async function clearSessionRules() {
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [DNR_RULE_ID],
    });
  } catch (err) {
    console.warn("Failed clearing DNR session rules:", err);
  }
}

chrome.runtime.onInstalled.addListener(() => {
  clearExtensionUpdateLock();
  clearPendingRunnerStop();
  enableSidePanelOnActionClick();
  clearSessionRules();
  updateActionBadge({ running: false });
});

chrome.runtime.onStartup.addListener(() => {
  clearPendingRunnerStop();
  enableSidePanelOnActionClick();
  clearSessionRules();
  updateActionBadge({ running: false });
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "FETCHER_SET_HEADERS") {
    const extHost = new URL(chrome.runtime.getURL("")).hostname;
    const requestHeaders = [
      { header: "sec-fetch-dest", operation: "set", value: "document" },
      { header: "sec-fetch-mode", operation: "set", value: "navigate" },
      { header: "sec-fetch-site", operation: "set", value: "same-origin" },
    ];
    if (message.refererUrl) {
      requestHeaders.unshift({ header: "referer", operation: "set", value: message.refererUrl });
    }
    chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [DNR_RULE_ID],
      addRules: [{
        id: DNR_RULE_ID,
        priority: 1,
        action: { type: "modifyHeaders", requestHeaders },
        condition: {
          initiatorDomains: [extHost],
          urlFilter: "*://*.scribblehub.com/*",
        },
      }],
    }).then(() => sendResponse({ ok: true }), (error) => sendResponse({ error: error.message }));
    return true;
  }
  if (message?.type === "FETCHER_CLEAR_HEADERS") {
    chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [DNR_RULE_ID] })
      .then(() => sendResponse({ ok: true }), (error) => sendResponse({ error: error.message }));
    return true;
  }
  if (message?.type === "FETCHER_SYNC_COOKIES") {
    syncPartitionedCookies()
      .then(() => sendResponse({ ok: true }), (error) => sendResponse({ error: error.message }));
    return true;
  }
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === "background-runner") {
    runnerPort = port;
    port.onMessage.addListener((message) => {
      if (message?.type === "RUNNER_STATUS") {
        hasFreshRunnerStatus = true;
        const reportedStatus = message.status || {};
        const preserveClearedVolumes = runnerVolumeClear.value
          && Array.isArray(reportedStatus.volumes)
          && reportedStatus.volumes.length > 0;
        const isTerminalStatusForDispatchedRun = pendingRunnerStartDispatched
          && !reportedStatus.running
          && reportedStatus.context?.runId != null
          && reportedStatus.context.runId === runnerStatus.context?.runId;
        if (pendingRunnerStart && !reportedStatus.running && !isTerminalStatusForDispatchedRun) {
          setRunnerStatus({
            ...runnerStatus,
            ...(Array.isArray(reportedStatus.volumes) ? { volumes: reportedStatus.volumes } : {}),
          });
        } else {
          setRunnerStatus({ ...runnerStatus, ...reportedStatus });
          if (reportedStatus.running || isTerminalStatusForDispatchedRun) {
            pendingRunnerStart = false;
            pendingRunnerStartDispatched = false;
            pendingRunnerStartToken = null;
          }
        }
        if (runnerStop.value) {
          if (runnerStatus.running && runnerPort === port) {
            port.postMessage({ type: "STOP_RUN" });
          } else if (!runnerStatus.running) {
            clearPendingRunnerStop();
          }
        }
        if (preserveClearedVolumes) runnerStatus.volumes = [];
        publishRunnerStatus(!runnerStatus.running);
        if (!runnerStatus.running && sidePanelPorts.size === 0) {
          closeOffscreenRunner();
        }
      } else if (message?.type === "DOWNLOAD") {
        downloadBlob(message, port);
      } else if (message?.type === "CANCEL_DOWNLOAD") {
        chrome.downloads.cancel(message.downloadId).catch(() => {
          // The download may already have completed or been cancelled.
        });
      } else if (message?.type === "VOLUMES_CLEARED") {
        setPendingRunnerVolumeClear(false).catch((err) => console.warn("Failed to acknowledge cleared runner volumes:", err));
      }
    });
    port.onDisconnect.addListener(() => {
      if (runnerPort === port) runnerPort = null;
    });
    Promise.all([restoreRunnerStatus(), runnerStop.restore(), runnerVolumeClear.restore()]).then(() => {
      if (runnerPort !== port) return;
      if (runnerStop.value) port.postMessage({ type: "STOP_RUN" });
      if (runnerVolumeClear.value) port.postMessage({ type: "CLEAR_VOLUMES" });
      port.postMessage({ type: "GET_RUNNER_STATUS" });
    });
    return;
  }

  if (port.name === "sidepanel-ui") {
    sidePanelPorts.add(port);
    restoreRunnerStatus().then(() => {
      port.postMessage({ type: "RUNNER_STATUS", status: runnerStatus });
      runnerPort?.postMessage({ type: "GET_RUNNER_STATUS" });
    });
    restoreUpdateLock().then(() => port.postMessage(updateLockStatusMessage()));
    port.onMessage.addListener(async (message) => {
      let ownsPendingRunnerStart = false;
      let startRequestToken = null;
      try {
        if (message?.type === "START_RUN") {
          if (startingRunnerRequestToken !== null || runnerStatus.running || pendingRunnerStart) {
            throw new Error("A background download is already running.");
          }
          const startToken = ++runnerStartToken;
          startRequestToken = startToken;
          startingRunnerRequestToken = startToken;
          await Promise.all([
            restoreUpdateLock(),
            runnerStop.restore(),
            runnerVolumeClear.restore(),
          ]);
          await expireUpdateLockIfNeeded();
          if (startingRunnerRequestToken !== startToken) return;
          if (runnerStop.value) {
            if (await chrome.offscreen.hasDocument()) {
              startingRunnerRequestToken = null;
              throw new Error("The previous download is still stopping. Try again shortly.");
            }
            await runnerStop.set(false);
          }
          if (runnerStatus.running || pendingRunnerStart) {
            startingRunnerRequestToken = null;
            throw new Error("A background download is already running.");
          }
          if (updateLockState) {
            startingRunnerRequestToken = null;
            throw new Error("An extension update is in progress.");
          }
          await restoreRunnerStatus();
          await expireUpdateLockIfNeeded();
          if (startingRunnerRequestToken !== startToken) return;
          if (runnerStatus.running || pendingRunnerStart || updateLockState) {
            startingRunnerRequestToken = null;
            throw new Error(updateLockState
              ? "An extension update is in progress."
              : "A background download is already running.");
          }
          startingRunnerRequestToken = null;
          pendingRunnerStart = true;
          pendingRunnerStartDispatched = false;
          pendingRunnerStartToken = startToken;
          ownsPendingRunnerStart = true;
          setRunnerStatus({
            ...runnerStatus,
            running: true,
            countText: "Preparing…",
            detail: "Starting background download…",
            context: getRunnerContext(message.config, `${Date.now()}-${startToken}`),
          });
          await chrome.storage.session.set({ backgroundRunnerStatus: runnerStatus });
          lastStatusPersistAt = Date.now();
          updateActionBadge(runnerStatus);
          broadcastRunnerStatus();
          await ensureOffscreenRunner();
          await waitForRunner();
          await waitForPendingRunnerVolumeClear();
          if (pendingRunnerStartToken !== startToken || !pendingRunnerStart) return;
          pendingRunnerStartDispatched = true;
          runnerPort.postMessage({
            type: "START_RUN",
            config: message.config,
            context: runnerStatus.context,
          });
        } else if (message?.type === "STOP_RUN") {
          if (startingRunnerRequestToken !== null) {
            startingRunnerRequestToken = null;
          } else if (pendingRunnerStart && !pendingRunnerStartDispatched) {
            pendingRunnerStart = false;
            pendingRunnerStartToken = null;
            setRunnerStatus({ ...runnerStatus, running: false, detail: "Background start cancelled." });
            publishRunnerStatus();
            closeOffscreenRunner();
          }
          if (runnerStatus.running || !hasFreshRunnerStatus) {
            const persistStop = runnerStop.set(true);
            try {
              if (runnerPort) runnerPort.postMessage({ type: "STOP_RUN" });
            } finally {
              await persistStop;
            }
          } else {
            runnerPort?.postMessage({ type: "STOP_RUN" });
          }
        } else if (message?.type === "DOWNLOAD") {
          await downloadBlob(message, port);
        } else if (message?.type === "CLEAR_VOLUMES") {
          await requestRunnerVolumeClear();
        } else if (message?.type === "UPDATE_LOCK_START") {
          const result = await acquireExtensionUpdateLock(message.lockId);
          port.postMessage({
            type: "UPDATE_LOCK_RESULT",
            requestId: message.requestId,
            lockId: message.lockId,
            ...result,
          });
        } else if (message?.type === "UPDATE_LOCK_END") {
          await releaseExtensionUpdateLock(message.lockId);
        } else if (message?.type === "UPDATE_LOCK_RENEW") {
          await renewExtensionUpdateLock(message.lockId);
        }
      } catch (err) {
        if (startRequestToken !== null && startingRunnerRequestToken === startRequestToken) {
          startingRunnerRequestToken = null;
        }
        if (
          ownsPendingRunnerStart &&
          pendingRunnerStart &&
          pendingRunnerStartToken === startRequestToken
        ) {
          pendingRunnerStart = false;
          pendingRunnerStartDispatched = false;
          pendingRunnerStartToken = null;
          setRunnerStatus({ ...runnerStatus, running: false, detail: err?.message || String(err) });
          publishRunnerStatus();
        }
        port.postMessage({ type: "CONTROL_ERROR", message: err?.message || String(err) });
      }
    });
    port.onDisconnect.addListener(() => {
      sidePanelPorts.delete(port);
      if (sidePanelPorts.size === 0 && !runnerStatus.running) closeOffscreenRunner();
    });
  }
});

async function ensureOffscreenRunner() {
  await queueRunnerLifecycle(async () => {
    if (await chrome.offscreen.hasDocument()) return;
    await chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["DOM_PARSER", "BLOBS"],
      justification: "Keep chapter parsing and EPUB generation running after the side panel closes, including its EPUB Blob URLs.",
    });
  });
}

async function waitForRunner() {
  for (let attempt = 0; attempt < 50 && !runnerPort; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!runnerPort) throw new Error("The background download runner did not start.");
}

async function closeOffscreenRunner() {
  await queueRunnerLifecycle(async () => {
    await restoreRunnerStatus();
    if (runnerStatus.running || pendingRunnerStart || sidePanelPorts.size > 0) return;
    try {
      const hasDocument = await chrome.offscreen.hasDocument();
      if (runnerStatus.running || pendingRunnerStart || sidePanelPorts.size > 0) return;
      if (hasDocument) {
        runnerPort?.postMessage({ type: "CLOSE_RUNNER" });
        await chrome.offscreen.closeDocument();
      }
      setRunnerStatus({ ...runnerStatus, volumes: [] });
      await chrome.storage.session.set({ backgroundRunnerStatus: runnerStatus });
      updateActionBadge(runnerStatus);
      broadcastRunnerStatus();
    } catch (err) {
      console.warn("Failed to close background runner:", err);
    }
  });
}

// Everything the side panel needs to restore a run's story and settings after reconnecting.
function getRunnerContext(config = {}, runId = null) {
  const state = config.state || {};
  return {
    runId,
    state: Object.fromEntries(RUN_STATE_KEYS.map((key) => [key, state[key]])),
    ...Object.fromEntries(RUN_CONFIG_KEYS.map((key) => [key, config[key]])),
  };
}

async function restoreRunnerStatus() {
  if (!restoringRunnerStatus) {
    const revision = runnerStatusRevision;
    restoringRunnerStatus = chrome.storage.session.get("backgroundRunnerStatus")
      .then((stored) => {
        // A local transition can happen while session storage is being read.
        if (stored.backgroundRunnerStatus && !hasFreshRunnerStatus && revision === runnerStatusRevision) {
          setRunnerStatus(stored.backgroundRunnerStatus);
        }
      })
      .finally(() => {
        restoringRunnerStatus = null;
      });
  }
  await restoringRunnerStatus;
}

async function setPendingRunnerVolumeClear(pending) {
  const persisted = runnerVolumeClear.set(pending);
  if (pending) createRunnerVolumeClearBarrier();
  try {
    await persisted;
  } finally {
    if (!pending) {
      resolveRunnerVolumeClearBarrier?.();
      runnerVolumeClearBarrier = null;
      resolveRunnerVolumeClearBarrier = null;
    }
  }
}

function createRunnerVolumeClearBarrier() {
  if (runnerVolumeClearBarrier) return;
  runnerVolumeClearBarrier = new Promise((resolve) => {
    resolveRunnerVolumeClearBarrier = resolve;
  });
}

async function waitForPendingRunnerVolumeClear() {
  if (!runnerVolumeClear.restored) await runnerVolumeClear.restore();
  if (runnerVolumeClear.value) {
    createRunnerVolumeClearBarrier();
    await runnerVolumeClearBarrier;
  }
}

async function requestRunnerVolumeClear() {
  await restoreRunnerStatus();
  await runnerVolumeClear.restore();
  setRunnerStatus({ ...runnerStatus, volumes: [] });
  await Promise.all([
    chrome.storage.session.set({ backgroundRunnerStatus: runnerStatus }),
    setPendingRunnerVolumeClear(true),
  ]);
  broadcastRunnerStatus();
  try {
    runnerPort?.postMessage({ type: "CLEAR_VOLUMES" });
  } catch (err) {
    console.warn("Failed to clear volumes in the background runner:", err);
  }
}

function clearPendingRunnerStop() {
  runnerStop.set(false).catch((err) => console.warn("Failed to clear pending stop request:", err));
}

const UPDATE_LOCK_TTL_MS = 10 * 60 * 1000;

async function restoreUpdateLock() {
  if (updateLockStateRestored) return;
  if (!restoringUpdateLock) {
    const revision = updateLockStateRevision;
    restoringUpdateLock = chrome.storage.session.get("extensionUpdateLock")
      .then(async (stored) => {
        if (revision !== updateLockStateRevision) return;
        const lock = stored.extensionUpdateLock;
        updateLockState = lock?.expiresAt > Date.now() ? lock : null;
        updateLockStateRevision += 1;
        updateLockStateRestored = true;
        if (!updateLockState && lock) await persistClearedExpiredLock();
      })
      .finally(() => {
        restoringUpdateLock = null;
      });
  }
  await restoringUpdateLock;
}

async function persistClearedExpiredLock() {
  try {
    await chrome.storage.session.set({ extensionUpdateLock: null });
  } catch (err) {
    console.warn("Failed to clear expired extension update lock:", err);
  }
  broadcastUpdateLockStatus();
}

/** Clear an expired lock. Call only from inside queueUpdateLockMutation. */
async function expireUpdateLock() {
  if (!updateLockState || updateLockState.expiresAt > Date.now()) return false;
  updateLockState = null;
  updateLockStateRevision += 1;
  await persistClearedExpiredLock();
  return true;
}

/** Store a new lock value and tell every panel. Call only from inside queueUpdateLockMutation. */
async function writeUpdateLock(lock) {
  updateLockState = lock;
  updateLockStateRevision += 1;
  await chrome.storage.session.set({ extensionUpdateLock: lock });
  broadcastUpdateLockStatus();
}

async function expireUpdateLockIfNeeded() {
  await restoreUpdateLock();
  return queueUpdateLockMutation(expireUpdateLock);
}

async function acquireExtensionUpdateLock(lockId) {
  try {
    await Promise.all([restoreRunnerStatus(), restoreUpdateLock()]);
    return await queueUpdateLockMutation(async () => {
      await expireUpdateLock();
      if (updateLockState && updateLockState.id !== lockId) {
        return { acquired: false, message: "An extension update is already in progress." };
      }
      if (runnerStatus.running || pendingRunnerStart || startingRunnerRequestToken !== null) {
        return { acquired: false, message: "Wait for the current download to finish before updating." };
      }
      // Written by hand rather than via writeUpdateLock so a failed write can be rolled back.
      const requestedLock = { id: lockId, expiresAt: Date.now() + UPDATE_LOCK_TTL_MS };
      updateLockState = requestedLock;
      updateLockStateRevision += 1;
      try {
        await chrome.storage.session.set({ extensionUpdateLock: updateLockState });
      } catch (err) {
        if (updateLockState === requestedLock) {
          updateLockState = null;
          updateLockStateRevision += 1;
        }
        return { acquired: false, message: err?.message || "Could not reserve the extension for updating." };
      }
      broadcastUpdateLockStatus();
      return { acquired: true };
    });
  } catch (err) {
    return { acquired: false, message: err?.message || "Could not reserve the extension for updating." };
  }
}

async function renewExtensionUpdateLock(lockId) {
  await restoreUpdateLock();
  return queueUpdateLockMutation(async () => {
    if (!updateLockState || updateLockState.id !== lockId) return false;
    if (updateLockState.expiresAt <= Date.now()) {
      await writeUpdateLock(null);
      return false;
    }
    await writeUpdateLock({ ...updateLockState, expiresAt: Date.now() + UPDATE_LOCK_TTL_MS });
    return true;
  });
}

async function releaseExtensionUpdateLock(lockId) {
  await restoreUpdateLock();
  return queueUpdateLockMutation(async () => {
    if (!updateLockState || updateLockState.id !== lockId) return;
    await writeUpdateLock(null);
  });
}

function clearExtensionUpdateLock() {
  updateLockStateRevision += 1;
  updateLockState = null;
  updateLockStateRestored = true;
  queueUpdateLockMutation(() => writeUpdateLock(null))
    .catch((err) => console.warn("Failed to clear extension update lock:", err));
}

function updateLockStatusMessage() {
  return {
    type: "UPDATE_LOCK_STATUS",
    inProgress: Boolean(updateLockState),
    expiresAt: updateLockState?.expiresAt || null,
  };
}

function broadcastUpdateLockStatus() {
  postToSidePanels(updateLockStatusMessage());
}

function persistRunnerStatus(force = false) {
  if (!force && Date.now() - lastStatusPersistAt < 2000) return;
  lastStatusPersistAt = Date.now();
  chrome.storage.session.set({ backgroundRunnerStatus: runnerStatus });
}

function setRunnerStatus(status) {
  runnerStatus = status;
  runnerStatusRevision += 1;
}

function publishRunnerStatus(forcePersist = true) {
  persistRunnerStatus(forcePersist);
  updateActionBadge(runnerStatus);
  broadcastRunnerStatus();
}

function broadcastRunnerStatus() {
  postToSidePanels({ type: "RUNNER_STATUS", status: runnerStatus });
}

function postToSidePanels(message) {
  for (const panelPort of sidePanelPorts) {
    try {
      panelPort.postMessage(message);
    } catch (err) {
      sidePanelPorts.delete(panelPort);
      console.warn("Removing disconnected side panel port after failed broadcast:", err);
    }
  }
}

function updateActionBadge(status) {
  const key = status.running ? `RUN:${status.countText || ""}` : "idle";
  if (key === actionBadgeKey) return;
  actionBadgeKey = key;
  const text = status.running ? "RUN" : "";
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeBackgroundColor({ color: "#4f46e5" });
  chrome.action.setTitle({
    title: status.running
      ? `Scribble Hub to EPUB — ${status.countText || "download running"}`
      : "Open Scribble Hub to EPUB",
  });
}

async function downloadBlob(message, responsePort = null) {
  try {
    const downloadId = await chrome.downloads.download({
      url: message.url,
      filename: message.filename,
      saveAs: Boolean(message.saveAs),
    });
    if (responsePort?.name === "background-runner" && runnerPort !== responsePort) {
      await cancelBrowserDownload(downloadId);
      sendDownloadResult(runnerPort, {
        type: "DOWNLOAD_RESULT",
        requestId: message.requestId,
        error: "The background runner reconnected before the download was confirmed.",
      });
      return;
    }
    const sent = sendDownloadResult(responsePort, { type: "DOWNLOAD_RESULT", requestId: message.requestId, downloadId });
    if (!sent && responsePort?.name === "background-runner") await cancelBrowserDownload(downloadId);
  } catch (err) {
    sendDownloadResult(responsePort, {
      type: "DOWNLOAD_RESULT",
      requestId: message.requestId,
      error: err?.message || String(err),
    });
  }
}

function sendDownloadResult(responsePort, message) {
  // A reconnected runner has a new port; send its result there, not to the dead one.
  const destination = responsePort?.name === "background-runner" ? runnerPort || responsePort : responsePort;
  if (!destination) return false;
  try {
    destination.postMessage(message);
    return true;
  } catch {
    return false;
  }
}

async function cancelBrowserDownload(downloadId) {
  try {
    await chrome.downloads.cancel(downloadId);
  } catch {
    // The download may already have completed or been cancelled.
  }
}

async function syncPartitionedCookies() {
  const partitioned = await chrome.cookies.getAll({
    domain: "scribblehub.com",
    partitionKey: {},
  });
  for (const cookie of partitioned) {
    if (!cookie.partitionKey) continue;
    const cleanDomain = cookie.domain.startsWith(".") ? cookie.domain.slice(1) : cookie.domain;
    await chrome.cookies.set({
      domain: cookie.domain,
      url: `https://${cleanDomain}${cookie.path || "/"}`,
      name: cookie.name,
      value: cookie.value,
      path: cookie.path,
      secure: cookie.secure,
      httpOnly: cookie.httpOnly,
      sameSite: cookie.sameSite,
      expirationDate: cookie.expirationDate,
      storeId: cookie.storeId,
    });
  }
}
