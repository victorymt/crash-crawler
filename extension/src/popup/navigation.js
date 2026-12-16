import { matchingTab, navigationSites, navigationState, openOrigins, siteUrl, visitPeriod } from "../shared/navigation.js";
import { visitOrigin } from "../shared/recent_visits.js";

const byId = id => document.getElementById(id);

// An unpacked extension can load a newer popup while the old worker is alive.
export function popupNavigation({ navigation, configs = [], sites } = {}) {
  // Paused providers are present in sites but absent from the monitored configs.
  const providers = Array.isArray(sites) ? sites.filter(site => site.type !== "bookmark")
    : Array.isArray(configs) ? configs : [];
  const state = navigationState(navigation, providers);
  return {
    ...state,
    sites: Array.isArray(sites) ? sites : navigationSites(providers, state),
    legacy: !navigation
  };
}

function shortTime(timestamp) {
  if (!timestamp) return "";
  const minutes = Math.floor((Date.now() - timestamp) / 60000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  if (visitPeriod(timestamp) === "今天") return `${Math.floor(minutes / 60)} 小时前`;
  return new Date(timestamp).toLocaleString("zh-CN", visitPeriod(timestamp) === "昨天"
    ? { hour: "2-digit", minute: "2-digit" } : { month: "numeric", day: "numeric" });
}

export function createNavigation({ sendMessage, escapeHtml, render, showAdded }) {
  let visits = {};
  let navigation = popupNavigation();
  let current = null;
  let tabs = [];
  let origins = new Set();
  let readVersion = 0;
  let editing = null;
  let dragId = "";
  const editor = byId("site-editor");
  const favorites = byId("pinned-list");
  const siteById = id => navigation.sites.find(site => site.id === id);
  const change = change => sendMessage({ type: "navigation:change", change });
  async function openSite(id, background) {
    if (!navigation.legacy) return sendMessage({ type: "navigation:open", id, background });
    const site = siteById(id);
    if (!site) throw new Error("站点已移除或停用");
    const tab = !background && !current?.incognito && matchingTab(site, await chrome.tabs.query({}), current?.id);
    if (!tab) return chrome.tabs.create({ url: siteUrl(site.targetUrl).href, active: !background });
    await chrome.tabs.update(tab.id, { active: true });
    if (tab.windowId !== current?.id) await chrome.windows.update(tab.windowId, { focused: true });
  }
  function notify(text, error = false) {
    byId("nav-message").classList.toggle("error", error);
    byId("nav-message").textContent = text;
  }
  function onError(error) { notify(error.message, true); }

  async function readTabs() {
    const version = ++readVersion;
    const window = await chrome.windows.getCurrent();
    const next = window.incognito ? [] : await chrome.tabs.query({});
    if (version !== readVersion) return;
    current = window;
    tabs = next;
    const previous = origins;
    origins = openOrigins(tabs);
    if (navigation.sites.some(site => {
      const origin = visitOrigin(site.targetUrl);
      return origins.has(origin) !== previous.has(origin);
    })) render();
  }
  let pendingRead;
  function scheduleRead() {
    if (pendingRead != null) return;
    pendingRead = setTimeout(() => {
      pendingRead = null;
      readTabs().catch(onError);
    }, 80);
  }
  chrome.tabs.onRemoved.addListener(scheduleRead);
  chrome.tabs.onUpdated.addListener((id, info) => {
    if (info.url || info.status === "complete") scheduleRead();
  });

  function icon(site) {
    const url = new URL(chrome.runtime.getURL("/_favicon/"));
    url.searchParams.set("pageUrl", site.targetUrl);
    url.searchParams.set("size", "32");
    return `<span class="site-icon" aria-hidden="true">${escapeHtml(Array.from(site.name)[0] || "·")}<img alt="" src="${escapeHtml(url.href)}"></span>`;
  }
  document.addEventListener("error", event => {
    if (event.target.matches?.(".site-icon img")) event.target.remove();
  }, true);

  function row(site) {
    const id = escapeHtml(site.id);
    const name = escapeHtml(site.name);
    const pinned = navigation.pinned.includes(site.id);
    const time = visits[site.id];
    const { origin, host } = new URL(site.targetUrl);
    const tab = origins.has(origin);
    const subtitle = [host, !navigation.navigationOnly && navigation.paused.includes(site.id) ? "仅导航" : "", site.note].filter(Boolean).join("  ·  ");
    const action = tab ? "切换到已打开的标签页" : "打开";
    return `<div class="site-row">
      <button class="site-link" data-open="${id}" title="${action} · ${escapeHtml(site.targetUrl)}">
        ${icon(site)}<span class="site-label"><strong>${name}</strong><small>${escapeHtml(subtitle)}</small></span>
        ${tab ? '<span class="open-mark">已打开</span>' : ""}
        <span class="last-visit" title="${time ? escapeHtml(new Date(time).toLocaleString("zh-CN")) : ""}">${shortTime(time)}</span>
      </button>
      ${navigation.legacy ? "" : `<button class="pin" data-pin="${id}" title="${pinned ? "取消固定" : "固定到常用"}" aria-label="固定 ${name}" aria-pressed="${pinned}">${pinned ? "★" : "☆"}</button>
      <button class="edit" data-edit="${id}" title="编辑导航与监控" aria-label="编辑 ${name}">•••</button>`}
    </div>`;
  }

  function updatePins(visible) {
    const pinned = visible ? navigation.pinned.map(siteById).filter(Boolean) : [];
    byId("favorites").hidden = pinned.length === 0;
    favorites.innerHTML = pinned.map(site => `<button draggable="true" data-open="${escapeHtml(site.id)}" title="${escapeHtml(site.name)} · 拖动排序，中键后台打开">
      ${icon(site)}<span class="pin-label">${escapeHtml(site.name)}</span></button>`).join("");
  }

  favorites.addEventListener("dragstart", event => {
    dragId = event.target.closest("[data-open]")?.dataset.open;
    event.dataTransfer.setData("text/plain", dragId);
    event.dataTransfer.effectAllowed = "move";
  });
  favorites.addEventListener("dragover", event => {
    if (dragId) event.preventDefault();
  });
  favorites.addEventListener("drop", event => {
    event.preventDefault();
    const to = event.target.closest("[data-open]")?.dataset.open;
    if (to && dragId && to !== dragId) change({ action: "move", id: dragId, to }).catch(onError);
  });
  favorites.addEventListener("dragend", () => { dragId = ""; });

  function edit(site, page) {
    editing = site;
    const provider = site && site.type !== "bookmark";
    const url = page && new URL(page.url);
    byId("editor-title").textContent = site ? "编辑导航" : "收藏站点";
    byId("site-name").value = site?.name || page?.title?.slice(0, 100) || "";
    byId("site-url").value = site?.targetUrl || (url ? url.origin + url.pathname : "");
    byId("site-url").readOnly = Boolean(provider);
    byId("site-pin").checked = navigation.pinned.includes(site?.id);
    byId("site-monitor").value = navigation.paused.includes(site?.id) ? "paused"
      : navigation.visitOnly.includes(site?.id) ? "visit" : "auto";
    byId("monitor-field").hidden = !provider || navigation.navigationOnly;
    byId("permission-field").hidden = Boolean(provider);
    byId("site-access").checked = true;
    byId("remove-site").hidden = !site || Boolean(provider);
    byId("remove-site").textContent = "删除收藏";
    delete byId("remove-site").dataset.confirm;
    byId("forget-site").hidden = !visits[site?.id];
    byId("editor-note").textContent = provider
      ? (navigation.navigationOnly ? "简称只用于导航。全局仅导航已开启。" : "访问时更新会跳过定时刷新，仍可手动检查。仅导航会暂停监控并保留已有数据。")
      : "仅保存导航，不采集余额。未授权时仍可收藏，可能无法识别已有标签页。";
    byId("editor-error").textContent = "";
    editor.showModal();
    byId("site-name").select();
  }

  async function submit(action) {
    const id = editing?.id;
    const data = { action, id };
    let denied = false;
    byId("save-site").disabled = true;
    try {
      if (action === "save") {
        const url = siteUrl(byId("site-url").value);
        Object.assign(data, {
          name: byId("site-name").value, targetUrl: url.href,
          pinned: byId("site-pin").checked, paused: byId("site-monitor").value === "paused",
          visitOnly: byId("site-monitor").value === "visit",
          visited: !current?.incognito && tabs.some(tab => tab.active && tab.windowId === current?.id && visitOrigin(tab.url) === url.origin)
        });
        if (!byId("permission-field").hidden && byId("site-access").checked) {
          const pattern = `${url.protocol}//${url.hostname}/*`;
          denied = !await chrome.permissions.request({ origins: [pattern] }).catch(() => false);
        }
      }
      const result = await change(data);
      editor.close();
      if (action === "save" && !id) await showAdded(result.id, data.visited);
      notify(denied ? "已收藏，未取得此站标签页识别权限" : "");
      readTabs().catch(onError);
    } catch (error) {
      byId("editor-error").textContent = error.message;
    } finally {
      byId("save-site").disabled = false;
    }
  }
  byId("navigation-only").addEventListener("change", async event => {
    const checkbox = event.target;
    checkbox.disabled = true;
    try {
      await change({ action: "mode", enabled: checkbox.checked });
    } catch (error) {
      checkbox.checked = navigation.navigationOnly;
      onError(error);
    } finally {
      checkbox.disabled = false;
    }
  });
  byId("site-form").addEventListener("submit", event => {
    event.preventDefault();
    submit("save");
  });
  byId("cancel-site").addEventListener("click", () => editor.close());
  byId("forget-site").addEventListener("click", () => submit("forget"));
  byId("remove-site").addEventListener("click", event => {
    if (event.target.dataset.confirm) return submit("remove");
    event.target.dataset.confirm = "true";
    event.target.textContent = "确认删除";
  });

  function activate(id, background) {
    openSite(id, background).then(() => {
      if (!background && !document.body.classList.contains("tab-view")) window.close();
    }).catch(onError);
  }

  document.querySelector("main").addEventListener("click", event => {
    const button = event.target.closest("button");
    if (!button) return;
    const { open, pin, edit: id } = button.dataset;
    if (open) activate(open, event.ctrlKey || event.metaKey);
    if (pin) change({ action: "pin", id: pin, pinned: !navigation.pinned.includes(pin) }).catch(onError);
    if (id) edit(siteById(id));
  });
  document.querySelector("main").addEventListener("auxclick", event => {
    const id = event.target.closest("[data-open]")?.dataset.open;
    if (event.button !== 1 || !id) return;
    event.preventDefault();
    openSite(id, true).catch(onError);
  });

  return {
    readTabs, row, updatePins, notify, activate,
    add(page) { edit(null, page); },
    update(state, recent) {
      navigation = state;
      visits = recent;
    }
  };
}
