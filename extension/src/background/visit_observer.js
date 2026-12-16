import { originsForConfig } from "../shared/config.js";

export const VISIT_CONTENT_SCRIPT_ID = "provider-usage-visit-observer";

// A login redirect can replace the content script during the cooldown. Keep
// one trailing check per provider across documents, even during a slow check.
export function createVisitScheduler(refresh, intervalMs = 15_000) {
  const states = new Map();
  return (id, pageUrl) => {
    if (!states.has(id)) states.set(id, { nextAt: 0 });
    const state = states.get(id);
    state.url = new URL(pageUrl).origin;
    if (state.pending) return state.pending;
    state.pending = (async () => {
      await state.running;
      const delay = state.nextAt - Date.now();
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
      state.pending = null;
      state.nextAt = Date.now() + intervalMs;
      const result = refresh(id, state.url);
      state.running = result.then(() => undefined, () => undefined);
      return result;
    })();
    return state.pending;
  };
}

function sameOrigin(left, right) {
  try {
    return new URL(left).origin === new URL(right).origin;
  } catch {
    return false;
  }
}

export function configsForObservedUrl(configs, pageUrl) {
  return (configs || []).filter((config) => {
    if (!config?.enabled || config.refreshOnVisit !== true) return false;
    const urls = [config.targetUrl, ...(config.secondaryUrls || []).map((page) => page.url)];
    return urls.some((url) => sameOrigin(url, pageUrl));
  });
}

async function grantedOrigins(configs) {
  const origins = [...new Set(configs.flatMap(originsForConfig))];
  if (!globalThis.chrome?.permissions?.contains) return origins;
  const checks = await Promise.all(origins.map(async (origin) => {
    try {
      return await chrome.permissions.contains({ origins: [origin] }) ? origin : null;
    } catch {
      return null;
    }
  }));
  return checks.filter(Boolean);
}

export async function syncVisitObserver(configs) {
  if (!globalThis.chrome?.scripting?.registerContentScripts) return { registered: false, matches: [] };
  try {
    await chrome.scripting.unregisterContentScripts({ ids: [VISIT_CONTENT_SCRIPT_ID] });
  } catch {
    // The script may not have been registered yet.
  }

  const observed = (configs || []).filter((config) => config.enabled && config.refreshOnVisit === true);
  const matches = await grantedOrigins(observed);
  if (!matches.length) return { registered: false, matches: [] };
  await chrome.scripting.registerContentScripts([{
    id: VISIT_CONTENT_SCRIPT_ID,
    js: ["src/content/provider_observer.js"],
    matches,
    runAt: "document_idle",
    persistAcrossSessions: true
  }]);
  return { registered: true, matches };
}
