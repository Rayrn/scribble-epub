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
let runnerLifecycleQueue = Promise.resolve();
let restoringRunnerStatus = null;
let runnerStatusRevision = 0;
let pendingRunnerStop = false;
let runnerStopStateRestored = false;
let restoringRunnerStopState = null;
let runnerStopStateRevision = 0;
let pendingRunnerVolumeClear = false;
let runnerVolumeClearRestored = false;
let restoringRunnerVolumeClear = null;
let runnerVolumeClearRevision = 0;
let runnerVolumeClearBarrier = null;
let resolveRunnerVolumeClearBarrier = null;
let updateLockState = null;
let restoringUpdateLock = null;
let updateLockStateRestored = false;
let updateLockStateRevision = 0;
let updateLockMutationQueue = Promise.resolve();
let hasFreshRunnerStatus = false;
let lastStatusPersistAt = 0;
let actionBadgeKey = null;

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
        const preserveClearedVolumes = pendingRunnerVolumeClear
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
        if (pendingRunnerStop) {
          if (runnerStatus.running && runnerPort === port) {
            port.postMessage({ type: "STOP_RUN" });
          } else if (!runnerStatus.running) {
            setPendingRunnerStop(false).catch((err) => console.warn("Failed to clear pending stop request:", err));
          }
        }
        if (preserveClearedVolumes) runnerStatus.volumes = [];
        persistRunnerStatus(!runnerStatus.running);
        updateActionBadge(runnerStatus);
        postToSidePanels({ type: "RUNNER_STATUS", status: runnerStatus });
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
    Promise.all([restoreRunnerStatus(), restorePendingRunnerStop(), restorePendingRunnerVolumeClear()]).then(() => {
      if (runnerPort !== port) return;
      if (pendingRunnerStop) port.postMessage({ type: "STOP_RUN" });
      if (pendingRunnerVolumeClear) port.postMessage({ type: "CLEAR_VOLUMES" });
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
    restoreUpdateLock().then(() => {
      port.postMessage({
        type: "UPDATE_LOCK_STATUS",
        inProgress: Boolean(updateLockState),
        expiresAt: updateLockState?.expiresAt || null,
      });
    });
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
            restorePendingRunnerStop(),
            restorePendingRunnerVolumeClear(),
          ]);
          await expireUpdateLockIfNeeded();
          if (startingRunnerRequestToken !== startToken) return;
          if (pendingRunnerStop) {
            if (await chrome.offscreen.hasDocument()) {
              startingRunnerRequestToken = null;
              throw new Error("The previous download is still stopping. Try again shortly.");
            }
            await setPendingRunnerStop(false);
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
          await restoreUpdateLock();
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
            persistRunnerStatus(true);
            updateActionBadge(runnerStatus);
            broadcastRunnerStatus();
            closeOffscreenRunner();
          }
          if (runnerStatus.running || !hasFreshRunnerStatus) {
            const persistStop = setPendingRunnerStop(true);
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
          persistRunnerStatus(true);
          updateActionBadge(runnerStatus);
          broadcastRunnerStatus();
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

function queueRunnerLifecycle(operation) {
  const result = runnerLifecycleQueue.then(operation, operation);
  runnerLifecycleQueue = result.catch(() => {});
  return result;
}

function getRunnerContext(config = {}, runId = null) {
  const state = config.state || {};
  const {
    mode,
    seriesId,
    seriesUrl,
    title,
    author,
    coverUrl,
    description,
    genres,
    totalChapters,
    firstChapterUrl,
    continueChapterUrl,
    continueChapterLabel,
    startBySeriesIndex,
    startUrl,
    startLabel,
    grabAllRemaining,
    tocEntries,
  } = state;
  return {
    runId,
    state: {
      mode,
      seriesId,
      seriesUrl,
      title,
      author,
      coverUrl,
      description,
      genres,
      totalChapters,
      firstChapterUrl,
      continueChapterUrl,
      continueChapterLabel,
      startBySeriesIndex,
      startUrl,
      startLabel,
      grabAllRemaining,
      tocEntries,
    },
    startNumber: config.startNumber,
    totalToGrab: config.totalToGrab,
    chunkSize: config.chunkSize,
    manualBreaks: config.manualBreaks,
    skipUrls: config.skipUrls,
    delaySeconds: config.delaySeconds,
    options: config.options,
    titleOverride: config.titleOverride,
    authorOverride: config.authorOverride,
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

async function restorePendingRunnerStop() {
  if (!runnerStopStateRestored && !restoringRunnerStopState) {
    const revision = runnerStopStateRevision;
    restoringRunnerStopState = chrome.storage.session.get("backgroundRunnerStopPending")
      .then((stored) => {
        if (revision !== runnerStopStateRevision) return;
        pendingRunnerStop = stored.backgroundRunnerStopPending === true;
        runnerStopStateRestored = true;
      })
      .finally(() => {
        restoringRunnerStopState = null;
      });
  }
  if (restoringRunnerStopState) await restoringRunnerStopState;
}

async function restorePendingRunnerVolumeClear() {
  if (!runnerVolumeClearRestored && !restoringRunnerVolumeClear) {
    const revision = runnerVolumeClearRevision;
    restoringRunnerVolumeClear = chrome.storage.session.get("backgroundRunnerVolumeClearPending")
      .then((stored) => {
        if (revision !== runnerVolumeClearRevision) return;
        pendingRunnerVolumeClear = stored.backgroundRunnerVolumeClearPending === true;
        runnerVolumeClearRestored = true;
        if (pendingRunnerVolumeClear) createRunnerVolumeClearBarrier();
      })
      .finally(() => {
        restoringRunnerVolumeClear = null;
      });
  }
  if (restoringRunnerVolumeClear) await restoringRunnerVolumeClear;
}

async function setPendingRunnerVolumeClear(pending) {
  runnerVolumeClearRevision += 1;
  pendingRunnerVolumeClear = pending;
  runnerVolumeClearRestored = true;
  if (pending) createRunnerVolumeClearBarrier();
  try {
    await chrome.storage.session.set({ backgroundRunnerVolumeClearPending: pending });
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
  if (!runnerVolumeClearRestored) await restorePendingRunnerVolumeClear();
  if (pendingRunnerVolumeClear) {
    createRunnerVolumeClearBarrier();
    await runnerVolumeClearBarrier;
  }
}

async function requestRunnerVolumeClear() {
  await restoreRunnerStatus();
  await restorePendingRunnerVolumeClear();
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

async function setPendingRunnerStop(pending) {
  runnerStopStateRevision += 1;
  pendingRunnerStop = pending;
  runnerStopStateRestored = true;
  await chrome.storage.session.set({ backgroundRunnerStopPending: pending });
}

function clearPendingRunnerStop() {
  runnerStopStateRevision += 1;
  pendingRunnerStop = false;
  runnerStopStateRestored = true;
  chrome.storage.session.set({ backgroundRunnerStopPending: false }).catch((err) => {
    console.warn("Failed to clear pending stop request:", err);
  });
}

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
        if (!updateLockState && lock) {
          try {
            await chrome.storage.session.set({ extensionUpdateLock: null });
          } catch (err) {
            console.warn("Failed to clear expired extension update lock:", err);
          }
          broadcastUpdateLockStatus();
        }
      })
      .finally(() => {
        restoringUpdateLock = null;
      });
  }
  await restoringUpdateLock;
}

function queueUpdateLockMutation(operation) {
  const result = updateLockMutationQueue.then(operation, operation);
  updateLockMutationQueue = result.catch(() => {});
  return result;
}

async function expireUpdateLockIfNeeded() {
  await restoreUpdateLock();
  return queueUpdateLockMutation(async () => {
    if (!updateLockState || updateLockState.expiresAt > Date.now()) return false;
    updateLockState = null;
    updateLockStateRevision += 1;
    try {
      await chrome.storage.session.set({ extensionUpdateLock: null });
    } catch (err) {
      console.warn("Failed to clear expired extension update lock:", err);
    }
    broadcastUpdateLockStatus();
    return true;
  });
}

async function acquireExtensionUpdateLock(lockId) {
  try {
    await Promise.all([restoreRunnerStatus(), restoreUpdateLock()]);
    return await queueUpdateLockMutation(async () => {
      if (updateLockState?.expiresAt <= Date.now()) {
        updateLockState = null;
        updateLockStateRevision += 1;
        try {
          await chrome.storage.session.set({ extensionUpdateLock: null });
        } catch (err) {
          console.warn("Failed to clear expired extension update lock:", err);
        }
        broadcastUpdateLockStatus();
      }
      if (updateLockState && updateLockState.id !== lockId) {
        return { acquired: false, message: "An extension update is already in progress." };
      }
      if (runnerStatus.running || pendingRunnerStart || startingRunnerRequestToken !== null) {
        return { acquired: false, message: "Wait for the current download to finish before updating." };
      }
      const requestedLock = { id: lockId, expiresAt: Date.now() + 10 * 60 * 1000 };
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
      updateLockState = null;
      updateLockStateRevision += 1;
      await chrome.storage.session.set({ extensionUpdateLock: null });
      broadcastUpdateLockStatus();
      return false;
    }
    updateLockState = { ...updateLockState, expiresAt: Date.now() + 10 * 60 * 1000 };
    updateLockStateRevision += 1;
    await chrome.storage.session.set({ extensionUpdateLock: updateLockState });
    broadcastUpdateLockStatus();
    return true;
  });
}

async function releaseExtensionUpdateLock(lockId) {
  await restoreUpdateLock();
  return queueUpdateLockMutation(async () => {
    if (!updateLockState || updateLockState.id !== lockId) return;
    updateLockState = null;
    updateLockStateRevision += 1;
    await chrome.storage.session.set({ extensionUpdateLock: null });
    broadcastUpdateLockStatus();
  });
}

function clearExtensionUpdateLock() {
  updateLockStateRevision += 1;
  updateLockState = null;
  updateLockStateRestored = true;
  queueUpdateLockMutation(async () => {
    updateLockState = null;
    updateLockStateRevision += 1;
    await chrome.storage.session.set({ extensionUpdateLock: null });
    broadcastUpdateLockStatus();
  }).catch((err) => console.warn("Failed to clear extension update lock:", err));
}

function broadcastUpdateLockStatus() {
  postToSidePanels({
    type: "UPDATE_LOCK_STATUS",
    inProgress: Boolean(updateLockState),
    expiresAt: updateLockState?.expiresAt || null,
  });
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
  if (responsePort?.name !== "background-runner") {
    try {
      responsePort?.postMessage(message);
      return true;
    } catch {
      return false;
    }
  }
  const destination = runnerPort || responsePort;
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
