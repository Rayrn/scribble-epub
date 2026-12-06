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
  enableSidePanelOnActionClick();
  clearSessionRules();
  updateActionBadge({ running: false });
});

chrome.runtime.onStartup.addListener(() => {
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
        if (pendingRunnerStart && !reportedStatus.running) {
          runnerStatus = {
            ...runnerStatus,
            ...(Array.isArray(reportedStatus.volumes) ? { volumes: reportedStatus.volumes } : {}),
          };
        } else {
          runnerStatus = { ...runnerStatus, ...reportedStatus };
          if (reportedStatus.running) {
            pendingRunnerStart = false;
            pendingRunnerStartDispatched = false;
            pendingRunnerStartToken = null;
          }
        }
        persistRunnerStatus(!runnerStatus.running);
        updateActionBadge(runnerStatus);
        for (const panelPort of sidePanelPorts) {
          panelPort.postMessage({ type: "RUNNER_STATUS", status: runnerStatus });
        }
        if (!runnerStatus.running && sidePanelPorts.size === 0) {
          closeOffscreenRunner();
        }
      } else if (message?.type === "DOWNLOAD") {
        downloadBlob(message, port);
      }
    });
    port.onDisconnect.addListener(() => {
      if (runnerPort === port) runnerPort = null;
    });
    restoreRunnerStatus().then(() => {
      if (runnerPort === port) port.postMessage({ type: "GET_RUNNER_STATUS" });
    });
    return;
  }

  if (port.name === "sidepanel-ui") {
    sidePanelPorts.add(port);
    restoreRunnerStatus().then(() => {
      port.postMessage({ type: "RUNNER_STATUS", status: runnerStatus });
      runnerPort?.postMessage({ type: "GET_RUNNER_STATUS" });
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
          await restoreRunnerStatus();
          if (startingRunnerRequestToken !== startToken) return;
          if (runnerStatus.running || pendingRunnerStart) {
            startingRunnerRequestToken = null;
            throw new Error("A background download is already running.");
          }
          startingRunnerRequestToken = null;
          pendingRunnerStart = true;
          pendingRunnerStartDispatched = false;
          pendingRunnerStartToken = startToken;
          ownsPendingRunnerStart = true;
          runnerStatus = {
            ...runnerStatus,
            running: true,
            countText: "Preparing…",
            detail: "Starting background download…",
            context: getRunnerContext(message.config),
          };
          await chrome.storage.session.set({ backgroundRunnerStatus: runnerStatus });
          lastStatusPersistAt = Date.now();
          updateActionBadge(runnerStatus);
          broadcastRunnerStatus();
          await ensureOffscreenRunner();
          await waitForRunner();
          if (pendingRunnerStartToken !== startToken || !pendingRunnerStart) return;
          pendingRunnerStartDispatched = true;
          runnerPort.postMessage({ type: "START_RUN", config: message.config });
        } else if (message?.type === "STOP_RUN") {
          if (startingRunnerRequestToken !== null) {
            startingRunnerRequestToken = null;
          } else if (pendingRunnerStart && !pendingRunnerStartDispatched) {
            pendingRunnerStart = false;
            pendingRunnerStartToken = null;
            runnerStatus = { ...runnerStatus, running: false, detail: "Background start cancelled." };
            persistRunnerStatus(true);
            updateActionBadge(runnerStatus);
            broadcastRunnerStatus();
            closeOffscreenRunner();
          }
          runnerPort?.postMessage({ type: "STOP_RUN" });
        } else if (message?.type === "DOWNLOAD") {
          await downloadBlob(message, port);
        } else if (message?.type === "CLEAR_VOLUMES") {
          runnerPort?.postMessage({ type: "CLEAR_VOLUMES" });
        }
      } catch (err) {
        if (startRequestToken !== null && startingRunnerRequestToken === startRequestToken) {
          startingRunnerRequestToken = null;
        }
        if (ownsPendingRunnerStart && pendingRunnerStart) {
          pendingRunnerStart = false;
          pendingRunnerStartDispatched = false;
          pendingRunnerStartToken = null;
          runnerStatus = { ...runnerStatus, running: false, detail: err?.message || String(err) };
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
    if (runnerStatus.running || pendingRunnerStart || sidePanelPorts.size > 0) return;
    try {
      const hasDocument = await chrome.offscreen.hasDocument();
      if (runnerStatus.running || pendingRunnerStart || sidePanelPorts.size > 0) return;
      if (hasDocument) {
        runnerPort?.postMessage({ type: "CLOSE_RUNNER" });
        await chrome.offscreen.closeDocument();
      }
      if (runnerStatus.running || pendingRunnerStart || sidePanelPorts.size > 0) return;
      runnerStatus = { ...runnerStatus, volumes: [] };
      await chrome.storage.session.set({ backgroundRunnerStatus: runnerStatus });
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

function getRunnerContext(config = {}) {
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
  } = state;
  return {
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
    },
    startNumber: config.startNumber,
    totalToGrab: config.totalToGrab,
    chunkSize: config.chunkSize,
    titleOverride: config.titleOverride,
    authorOverride: config.authorOverride,
  };
}

async function restoreRunnerStatus() {
  if (!restoringRunnerStatus) {
    restoringRunnerStatus = chrome.storage.session.get("backgroundRunnerStatus")
      .then((stored) => {
        if (stored.backgroundRunnerStatus && !hasFreshRunnerStatus) {
          runnerStatus = stored.backgroundRunnerStatus;
        }
      })
      .finally(() => {
        restoringRunnerStatus = null;
      });
  }
  await restoringRunnerStatus;
}

function persistRunnerStatus(force = false) {
  if (!force && Date.now() - lastStatusPersistAt < 2000) return;
  lastStatusPersistAt = Date.now();
  chrome.storage.session.set({ backgroundRunnerStatus: runnerStatus });
}

function broadcastRunnerStatus() {
  for (const panelPort of sidePanelPorts) {
    panelPort.postMessage({ type: "RUNNER_STATUS", status: runnerStatus });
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
    responsePort?.postMessage({ type: "DOWNLOAD_RESULT", requestId: message.requestId, downloadId });
  } catch (err) {
    responsePort?.postMessage({
      type: "DOWNLOAD_RESULT",
      requestId: message.requestId,
      error: err?.message || String(err),
    });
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
