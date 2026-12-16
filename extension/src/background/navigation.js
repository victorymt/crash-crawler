import { getNavigation, getProviderConfigs, recordProviderVisit } from "../shared/storage.js";
import { matchingTab, navigationSites, siteUrl } from "../shared/navigation.js";

// Finish the operation in the worker even when switching tabs closes the popup.
export async function openSite(id, background = false, browser = chrome) {
  const configs = await getProviderConfigs();
  const site = navigationSites(configs, await getNavigation(configs)).find(item => item.id === id);
  if (!site) throw new Error("站点已移除或停用");
  const url = siteUrl(site.targetUrl).href;
  const current = await browser.windows.getCurrent();
  if (!background && !current.incognito) {
    const tab = matchingTab(site, await browser.tabs.query({}), current.id);
    if (tab) {
      try {
        const latest = await browser.tabs.get(tab.id);
        if (matchingTab(site, [latest], current.id)) {
          await browser.tabs.update(latest.id, { active: true });
          if (latest.windowId !== current.id) await browser.windows.update(latest.windowId, { focused: true });
          await recordProviderVisit(url);
          return { switched: true };
        }
      } catch (error) {
        // A tab can close between the query and activation.
        if (await browser.tabs.get(tab.id).catch(() => null)) throw error;
      }
    }
  }
  const tab = await browser.tabs.create({ url, active: !background, windowId: current.id });
  if (!background && !current.incognito && !tab.incognito) await recordProviderVisit(url);
  return { switched: false };
}
