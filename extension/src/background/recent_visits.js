import { recordProviderVisit } from "../shared/storage.js";
import { visitOrigin } from "../shared/recent_visits.js";

export function registerRecentVisitListeners(browser = globalThis.chrome) {
  async function recordTab(tabId, visitedAt = Date.now()) {
    let tab;
    try {
      tab = await browser.tabs.get(tabId);
      if (!tab.active || tab.status !== "complete" || tab.incognito) return;
      const window = await browser.windows.get(tab.windowId);
      if (!window.focused) return;
      const origin = visitOrigin(tab.url);
      if (!origin) return;
      const url = new URL(origin);
      if (!await browser.permissions.contains({ origins: [`${url.protocol}//${url.hostname}/*`] })) return;

      // Recheck after async permission lookup: the user may have switched tabs.
      const current = await browser.tabs.get(tabId);
      const currentWindow = await browser.windows.get(tab.windowId);
      if (!current.active || current.status !== "complete" || current.url !== tab.url || !currentWindow.focused) return;
    } catch {
      // Closing a tab/window during observation is expected.
      return;
    }
    try {
      await recordProviderVisit(tab.url, visitedAt);
    } catch (error) {
      console.warn("Unable to record provider visit", error);
    }
  }

  browser.tabs?.onActivated?.addListener(({ tabId }) => recordTab(tabId));
  browser.tabs?.onUpdated?.addListener((tabId, change, tab) => {
    if (!tab.active || (change.status !== "complete" && !(change.url && tab.status === "complete"))) return;
    return recordTab(tabId);
  });
  browser.windows?.onFocusChanged?.addListener(async (windowId) => {
    if (windowId < 0) return;
    const visitedAt = Date.now();
    try {
      const [tab] = await browser.tabs.query({ active: true, windowId });
      if (tab) await recordTab(tab.id, visitedAt);
    } catch {
      // The window may have closed before its active tab was queried.
    }
  });
}
