/**
 * Service worker: owns browser-level services (request headers, cookies, downloads, the
 * toolbar badge) and the offscreen runner document's lifecycle. Run state lives in the
 * offscreen runner, which outlives this worker, so nothing here needs restoring after a restart.
 */
const DNR_RULE_ID = 7701;
const RUNNER_START_ATTEMPTS = 50;

let actionBadgeKey = null;
// Starts still creating or contacting the runner. Stop bumps the generation to cancel them.
let pendingStarts = 0;
let stopGeneration = 0;
let creatingRunner = null;
let updateLockState = null;
let restoringUpdateLock = null;
let updateLockStateRestored = false;
let updateLockStateRevision = 0;
const queueUpdateLockMutation = createSerialQueue();

/** Run async operations one at a time, continuing after failures. */
function createSerialQueue() {
  let tail = Promise.resolve();
  return (operation) => {
    const result = tail.then(operation, operation);
    tail = result.catch(() => {});
    return result;
  };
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
  enableSidePanelOnActionClick();
  clearSessionRules();
  updateActionBadge({ running: false });
});

chrome.runtime.onStartup.addListener(() => {
  enableSidePanelOnActionClick();
  clearSessionRules();
  updateActionBadge({ running: false });
});

/** Answer a message with an async result, reporting failures as `{ error }`. */
function respond(sendResponse, work) {
  Promise.resolve()
    .then(work)
    .then(sendResponse, (error) => sendResponse({ error: error?.message || String(error) }));
  return true;
}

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
  switch (message?.type) {
    case "START_RUN":
      return respond(sendResponse, () => startRun(message.config));
    case "STOP_RUN":
      return respond(sendResponse, stopRun);
    case "DOWNLOAD":
      return respond(sendResponse, async () => ({
        downloadId: await chrome.downloads.download({
          url: message.url,
          filename: message.filename,
          saveAs: Boolean(message.saveAs),
        }),
      }));
    case "CANCEL_DOWNLOAD":
      chrome.downloads.cancel(message.downloadId).catch(() => {
        // The download may already have completed or been cancelled.
      });
      return false;
    case "RUNNER_STATUS":
      updateActionBadge(message.status || {});
      return false;
    case "RUNNER_IDLE":
      closeRunnerIfUnused().catch((err) => console.warn("Failed to close background runner:", err));
      return false;
    case "UPDATE_LOCK_START":
      return respond(sendResponse, () => acquireExtensionUpdateLock(message.lockId));
    case "UPDATE_LOCK_RENEW":
      return respond(sendResponse, () => renewExtensionUpdateLock(message.lockId));
    case "UPDATE_LOCK_END":
      return respond(sendResponse, () => releaseExtensionUpdateLock(message.lockId));
    case "UPDATE_LOCK_STATUS_REQUEST":
      return respond(sendResponse, async () => {
        await restoreUpdateLock();
        return updateLockStatusMessage();
      });
    default:
      // RUNNER_* requests are answered by the offscreen runner itself.
      return false;
  }
});

function broadcast(message) {
  chrome.runtime.sendMessage(message).catch(() => {
    // No side panel is open to receive it.
  });
}

async function ensureRunnerDocument() {
  creatingRunner ??= (async () => {
    if (await chrome.offscreen.hasDocument()) return;
    await chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["DOM_PARSER", "BLOBS"],
      justification: "Keep chapter parsing and EPUB generation running after the side panel closes, including its EPUB Blob URLs.",
    });
  })().finally(() => {
    creatingRunner = null;
  });
  await creatingRunner;
}

/** Send a request to the offscreen runner; resolves undefined when no runner answers. */
async function askRunner(message) {
  try {
    return await chrome.runtime.sendMessage(message);
  } catch {
    return undefined;
  }
}

async function isRunnerBusy() {
  if (!(await chrome.offscreen.hasDocument())) return false;
  return Boolean((await askRunner({ type: "RUNNER_GET_STATUS" }))?.running);
}

/**
 * Start a run in the offscreen runner. Starts are serialised with update-lock changes so an
 * update cannot begin between the lock check and the runner accepting the run.
 */
async function startRun(config) {
  const generation = stopGeneration;
  const cancelled = () => generation !== stopGeneration;
  pendingStarts += 1;
  try {
    await restoreUpdateLock();
    return await queueUpdateLockMutation(async () => {
      if (cancelled()) return { cancelled: true };
      await expireUpdateLock();
      if (updateLockState) throw new Error("An extension update is in progress.");
      await ensureRunnerDocument();
      // A newly created document may not be listening yet, so retry until it answers.
      for (let tries = 0; tries < RUNNER_START_ATTEMPTS; tries += 1) {
        if (cancelled()) return { cancelled: true };
        const result = await askRunner({ type: "RUNNER_START", config });
        if (result) return result;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("The background download runner did not start.");
    });
  } finally {
    pendingStarts -= 1;
  }
}

async function stopRun() {
  stopGeneration += 1;
  if (await chrome.offscreen.hasDocument()) await askRunner({ type: "RUNNER_STOP" });
  return { ok: true };
}

/** Close an idle runner once no side panel can still use its generated EPUB links. */
async function closeRunnerIfUnused() {
  if (pendingStarts || creatingRunner) return;
  const panels = await chrome.runtime.getContexts({ contextTypes: ["SIDE_PANEL"] });
  if (panels.length > 0 || pendingStarts || !(await chrome.offscreen.hasDocument())) return;
  if (await isRunnerBusy()) return;
  await chrome.offscreen.closeDocument();
  updateActionBadge({ running: false });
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

async function acquireExtensionUpdateLock(lockId) {
  try {
    await restoreUpdateLock();
    return await queueUpdateLockMutation(async () => {
      await expireUpdateLock();
      if (updateLockState && updateLockState.id !== lockId) {
        return { acquired: false, message: "An extension update is already in progress." };
      }
      if (await isRunnerBusy()) {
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
  broadcast(updateLockStatusMessage());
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
