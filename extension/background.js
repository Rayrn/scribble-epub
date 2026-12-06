const DNR_RULE_ID = 7701;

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
});

chrome.runtime.onStartup.addListener(() => {
  enableSidePanelOnActionClick();
  clearSessionRules();
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === "sidepanel-lifecycle") {
    port.onDisconnect.addListener(() => {
      clearSessionRules();
    });
  }
});
