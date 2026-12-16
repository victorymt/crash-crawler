import { visitOrigin } from "./recent_visits.js";

// Navigation-only links stay local and never enter the portable Provider schema.
export function siteUrl(value) {
  if (typeof value !== "string" || value.length > 4096 || !visitOrigin(value)) {
    throw new Error("请输入有效的 http 或 https 地址");
  }
  const url = new URL(value);
  if (url.username || url.password) throw new Error("地址不能包含用户名或密码");
  return url;
}

function bookmark(id, input) {
  const url = siteUrl(input.targetUrl);
  return {
    id, name: String(input.name || "").trim().slice(0, 100) || url.hostname,
    type: "bookmark", enabled: true, targetUrl: url.href, group: "导航收藏"
  };
}

export function navigationState(raw, configs) {
  const providers = new Set(configs.map(item => item.id));
  const ids = new Set(providers);
  const bookmarks = [];
  for (const item of Array.isArray(raw?.bookmarks) ? raw.bookmarks : []) {
    if (!/^link:[a-f0-9-]+$/.test(item?.id) || ids.has(item.id)) continue;
    try {
      bookmarks.push(bookmark(item.id, item));
      ids.add(item.id);
    } catch { /* Ignore invalid local links without blocking the rest of the popup. */ }
  }
  const keep = (values, allowed) => [...new Set(Array.isArray(values) ? values : [])].filter(id => allowed.has(id));
  const paused = keep(raw?.paused, providers);
  return {
    bookmarks,
    navigationOnly: raw?.navigationOnly === true,
    pinned: keep(raw?.pinned, ids),
    paused,
    visitOnly: keep(raw?.visitOnly, providers).filter(id => !paused.includes(id)),
    aliases: Object.fromEntries(Object.entries(raw?.aliases || {}).filter(([id, text]) =>
      providers.has(id) && typeof text === "string" && text.trim()))
  };
}

export function navigationSites(configs, state) {
  return [...configs.filter(item => item.enabled).map(item => ({
    ...item, name: Object.hasOwn(state.aliases, item.id) ? state.aliases[item.id] : item.name
  })), ...state.bookmarks];
}

export function monitoredProviders(configs, state, trigger) {
  if (state.navigationOnly) return [];
  const visits = new Set(state.visitOnly);
  return configs.filter(item => item.enabled && !state.paused.includes(item.id)
    && !(trigger === "auto" && visits.has(item.id)))
    .map(item => trigger === "page-visit" && visits.has(item.id) ? { ...item, refreshOnVisit: true } : item);
}

// Called on freshly loaded state inside the service worker's storage lock.
export function changeNavigation(state, configs, change) {
  const { action, id } = change;
  if (action === "mode") {
    state.navigationOnly = change.enabled === true;
    return;
  }
  const sites = navigationSites(configs, state);
  const site = sites.find(item => item.id === id);
  if (!site && !(action === "save" && !id)) throw new Error("站点已移除或停用");
  const setPinned = (key, pinned) => {
    if (!pinned) state.pinned = state.pinned.filter(item => item !== key);
    else if (!state.pinned.includes(key)) state.pinned.push(key);
  };
  switch (action) {
    case "save": {
      if (site && site.type !== "bookmark") {
        const alias = String(change.name || "").trim().slice(0, 100);
        if (alias && alias !== configs.find(item => item.id === id).name) state.aliases[id] = alias;
        else delete state.aliases[id];
        state.paused = state.paused.filter(item => item !== id);
        state.visitOnly = state.visitOnly.filter(item => item !== id);
        if (change.paused === true) state.paused.push(id);
        else if (change.visitOnly === true) state.visitOnly.push(id);
        setPinned(id, change.pinned);
        return id;
      }
      const link = bookmark(id || `link:${crypto.randomUUID()}`, change);
      const duplicate = sites.find(item => item.id !== id && visitOrigin(item.targetUrl) === visitOrigin(link.targetUrl));
      if (duplicate) throw new Error(`该站点已存在于导航中（${duplicate.name}）`);
      if (id) state.bookmarks[state.bookmarks.findIndex(item => item.id === id)] = link;
      else state.bookmarks.push(link);
      setPinned(link.id, change.pinned);
      return link.id;
    }
    case "pin":
      setPinned(id, change.pinned);
      break;
    case "move": {
      const from = state.pinned.indexOf(id);
      const to = state.pinned.indexOf(change.to);
      if (from >= 0 && to >= 0) state.pinned.splice(to, 0, state.pinned.splice(from, 1)[0]);
      break;
    }
    case "remove":
      if (site.type !== "bookmark") throw new Error("请在设置页管理 Provider");
      state.bookmarks = state.bookmarks.filter(item => item.id !== id);
      setPinned(id, false);
      break;
    case "forget":
      break;
    default:
      throw new Error("未知导航操作");
  }
  return id;
}

export function openOrigins(tabs, incognito = false) {
  const origins = new Set();
  for (const tab of tabs) {
    if (tab.id == null || Boolean(tab.incognito) !== incognito) continue;
    const origin = visitOrigin(tab.pendingUrl || tab.url);
    if (origin) origins.add(origin);
  }
  return origins;
}

export function matchingTab(site, tabs, currentWindowId) {
  const origin = visitOrigin(site.targetUrl);
  if (!origin) return null;
  const score = tab => Number(tab.windowId === currentWindowId) * 4 + Number(tab.url === site.targetUrl) * 2 + Number(Boolean(tab.active));
  return tabs.filter(tab => !tab.incognito && tab.id != null && visitOrigin(tab.pendingUrl || tab.url) === origin)
    .sort((a, b) => score(b) - score(a) || (b.lastAccessed || 0) - (a.lastAccessed || 0))[0] || null;
}

export function visitPeriod(time, now = new Date()) {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  if (time >= start.getTime()) return "今天";
  start.setDate(start.getDate() - 1);
  if (time >= start.getTime()) return "昨天";
  start.setDate(start.getDate() - 5);
  return time >= start.getTime() ? "近七天" : "更早";
}
