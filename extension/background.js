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
let startsBegun = 0;
let stopGeneration = 0;
let creatingRunner = null;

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

function initializeExtension() {
  enableSidePanelOnActionClick();
  clearSessionRules();
  updateActionBadge({ running: false });
}

chrome.runtime.onInstalled.addListener(initializeExtension);
chrome.runtime.onStartup.addListener(initializeExtension);

/** Answer a message with an async result, reporting failures as `{ error }`. */
function respond(sendResponse, work) {
  Promise.resolve()
    .then(work)
    .then(sendResponse, (error) => sendResponse({ error: error?.message || String(error) }));
  return true;
}

async function setNavigationHeaders(refererUrl) {
  const extHost = new URL(chrome.runtime.getURL("")).hostname;
  const requestHeaders = [
    { header: "sec-fetch-dest", operation: "set", value: "document" },
    { header: "sec-fetch-mode", operation: "set", value: "navigate" },
    { header: "sec-fetch-site", operation: "set", value: "same-origin" },
  ];
  if (refererUrl) {
    requestHeaders.unshift({ header: "referer", operation: "set", value: refererUrl });
  }
  await chrome.declarativeNetRequest.updateSessionRules({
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
  });
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  switch (message?.type) {
    case "FETCHER_SET_HEADERS":
      return respond(sendResponse, async () => {
        await setNavigationHeaders(message.refererUrl);
        return { ok: true };
      });
    case "FETCHER_CLEAR_HEADERS":
      return respond(sendResponse, async () => {
        await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [DNR_RULE_ID] });
        return { ok: true };
      });
    case "FETCHER_SYNC_COOKIES":
      return respond(sendResponse, async () => {
        await syncPartitionedCookies();
        return { ok: true };
      });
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
    default:
      // RUNNER_* requests are answered by the offscreen runner itself.
      return false;
  }
});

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
  const status = await askRunner({ type: "RUNNER_GET_STATUS" });
  // A download request still waiting for its answer needs this document, even after Stop.
  return Boolean(status?.running || status?.downloadsPending);
}

/** Start a run in the offscreen runner, which refuses it while another operation holds the lock. */
async function startRun(config) {
  const generation = stopGeneration;
  const cancelled = () => generation !== stopGeneration;
  pendingStarts += 1;
  startsBegun += 1;
  try {
    await ensureRunnerDocument();
    // A newly created document may not be listening yet, so retry until it answers.
    for (let tries = 0; tries < RUNNER_START_ATTEMPTS; tries += 1) {
      if (cancelled()) return { cancelled: true };
      const result = await askRunner({ type: "RUNNER_START", config });
      if (result) return result;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("The background download runner did not start.");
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
  const startsSeen = startsBegun;
  const hasOpenPanel = async () =>
    (await chrome.runtime.getContexts({ contextTypes: ["SIDE_PANEL"] })).length > 0;
  if (await hasOpenPanel() || !(await chrome.offscreen.hasDocument())) return;
  if (await isRunnerBusy()) return;
  // A panel may have opened or a start may have begun while the checks above were waiting,
  // so their answers are stale.
  if (await hasOpenPanel() || startsBegun !== startsSeen || pendingStarts || creatingRunner) return;
  await chrome.offscreen.closeDocument();
  updateActionBadge({ running: false });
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
