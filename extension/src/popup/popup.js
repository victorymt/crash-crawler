import { groupProviderConfigs } from "../shared/provider_groups.js";
import { autoRefreshPlan, snapshotForConfig, snapshotHealth, snapshotNeedsRetry } from "../shared/snapshots.js";
import { bindProviderSearch, filterProvidersBySearch, providerSearchTerms } from "../shared/provider_search.js";
import { normalizeRecentVisits, recentProviderConfigs } from "../shared/recent_visits.js";
import { visitPeriod } from "../shared/navigation.js";
import { createNavigation, popupNavigation } from "./navigation.js";

let configs = [];
let snapshots = [];
let selectedId = "";
let activeOperation = false;
let providersLoaded = false;
let providersLoadError = "";
let currentPage = null;
const collapsedGroups = new Set();
let extensionSettings = {};
let supportsAutoRetry = false;
let groupCollapseInitialized = false;
let groupCollapseDefault = null;
let knownGroupNames = new Set();
let providerSearchQuery = "";
let providerView = "recent";
let healthFilter = "all";
let recentVisits = {};

function sendMessage(message) {
  return chrome.runtime.sendMessage(message).then((response) => {
    if (!response?.ok) throw new Error(response?.error || "操作失败");
    return response;
  });
}

function checkTime(value) {
  const date = new Date(value ?? NaN);
  if (!Number.isFinite(date.getTime())) return "暂无";
  return date.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

function showCheckResult(providers, cancelled = false) {
  if (cancelled) return setMessage("检查已取消");
  const failed = providers.filter(item => item.status !== "ok");
  if (providers.length === 1) {
    const [item] = providers;
    setMessage(`${item.name} · ${snapshotHealth(item).label}`, failed.length > 0);
  } else {
    setMessage(`已检查 ${providers.length} 个站点，${failed.length} 个未更新`, failed.length > 0);
  }
}

function recommendationLabel(value) {
  return ({ ok: "余额正常", watch: "需要关注", recharge: "建议充值" })[value] || "需要关注";
}

function setMessage(message, isError = false) {
  const node = document.getElementById("message");
  node.textContent = message || "";
  node.classList.toggle("error", Boolean(isError));
}

function setControlsDisabled(disabled) {
  document.getElementById("refresh-all").disabled = disabled || !configs.length;
  document.getElementById("add-bookmark").disabled = !providersLoaded || navigation.legacy;
  document.getElementById("retry-failed").disabled = disabled;
  const cancelButton = document.getElementById("cancel-refresh");
  cancelButton.disabled = !activeOperation;
  const addButton = document.getElementById("add-current-page");
  const existing = providerForCurrentPage();
  addButton.textContent = existing?.type === "page"
    ? "识别 Provider"
    : existing
      ? "已在 Provider"
      : "添加到 Provider";
  addButton.disabled = disabled || !providersLoaded || !currentPage || Boolean(existing && existing.type !== "page");
  document.querySelectorAll("[data-refresh-provider]").forEach((button) => {
    button.disabled = disabled;
  });
}

function setCancelVisible(visible) {
  const button = document.getElementById("cancel-refresh");
  button.hidden = !visible;
  button.disabled = !visible;
  if (!visible) document.getElementById("refresh-progress").hidden = true;
}

function hasFailedSnapshots() {
  return snapshots.some((snapshot) => snapshotNeedsRetry(snapshot));
}

function setRetryVisible(visible) {
  const button = document.getElementById("retry-failed");
  button.hidden = !visible;
  button.disabled = !visible || activeOperation;
}

function showRefreshProgress(run) {
  const progress = document.getElementById("refresh-progress");
  progress.hidden = false;
  progress.max = Math.max(1, Object.keys(run?.providers || {}).length);
  progress.value = Object.values(run?.providers || {}).filter((state) => state.state === "complete").length;
  const active = Object.values(run?.providers || {})
    .filter((state) => state.state === "running")
    .map((state) => state.currentStep)
    .filter(Boolean);
  setMessage(`后台刷新进度 ${progress.value}/${progress.max}${active.length ? ` · ${active[0]}` : ""}`);
}

async function monitorRefreshStatus(run) {
  let lastUpdated = run.updatedAt || run.startedAt || "";
  setCancelVisible(true);
  while (run?.state === "running") {
    showRefreshProgress(run);
    await new Promise((resolve) => window.setTimeout(resolve, 800));
    const data = await sendMessage({ type: "providers:refreshStatus" });
    run = data.refresh;
    if (!run) break;
    if (run.updatedAt !== lastUpdated) {
      lastUpdated = run.updatedAt || "";
      await loadStatus();
    }
  }
  if (!run) return;
  await loadStatus();
  const failed = Object.values(run.providers || {})
    .filter((state) => state.snapshotStatus && state.snapshotStatus !== "ok")
    .length;
  if (run.state === "cancelled") {
    setMessage("后台刷新已取消");
  } else if (run.state === "interrupted") {
    setMessage("后台刷新已中断", true);
  } else if (failed) {
    setMessage(`后台刷新完成：${failed} 个 Provider 需要重试`, true);
  } else if (run.state === "complete") {
    setMessage("后台刷新完成");
  }
  setRetryVisible(hasFailedSnapshots());
}

async function restoreRefreshStatus() {
  const data = await sendMessage({ type: "providers:refreshStatus" });
  const run = data.refresh;
  if (!run || run.state !== "running") {
    if (run?.state === "interrupted") setMessage("上次后台刷新已中断", true);
    setRetryVisible(hasFailedSnapshots());
    return;
  }
  activeOperation = true;
  setControlsDisabled(true);
  try {
    await monitorRefreshStatus(run);
  } finally {
    activeOperation = false;
    setControlsDisabled(false);
    setCancelVisible(false);
    setRetryVisible(hasFailedSnapshots());
  }
}

function pageOrigin(value) {
  try {
    const parsed = new URL(value);
    return ["http:", "https:"].includes(parsed.protocol) ? parsed.origin : "";
  } catch {
    return "";
  }
}

function providerForCurrentPage() {
  const origin = pageOrigin(currentPage?.url);
  return origin ? navigation.sites.find((config) => config.type !== "bookmark" && pageOrigin(config.targetUrl) === origin) : null;
}

async function loadCurrentPage() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const origin = pageOrigin(tab?.url);
  currentPage = origin ? { url: tab.url, title: tab.title || new URL(tab.url).hostname } : null;
  const button = document.getElementById("add-current-page");
  button.title = currentPage ? `添加 ${new URL(currentPage.url).hostname}` : "当前页面不可添加";
  setControlsDisabled(activeOperation);
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;"
  })[char]);
}

function formatQuotaAmount(value) {
  return Number.isFinite(value) ? value.toFixed(2) : "";
}

export function quotaSummary(value) {
  const match = String(value || "").match(/^\s*([$¥￥])?\s*(\d+(?:\.\d+)?)\s*([A-Za-z]{3,8})?\s*\/\s*([$¥￥])?\s*(\d+(?:\.\d+)?)\s*([A-Za-z]{3,8})?\s*$/);
  if (!match) return String(value || "");
  const [, leftSymbol, usedRaw, leftCurrency, rightSymbol, limitRaw, rightCurrency] = match;
  const used = Number(usedRaw);
  const limit = Number(limitRaw);
  if (!Number.isFinite(used) || !Number.isFinite(limit)) return String(value || "");
  const symbol = leftSymbol || rightSymbol || "";
  const currency = leftCurrency || rightCurrency || "";
  const format = (amount) => symbol
    ? `${symbol}${formatQuotaAmount(amount)}`
    : `${formatQuotaAmount(amount)}${currency ? ` ${currency}` : ""}`;
  const remaining = limit - used;
  const remainingLabel = remaining < 0 ? "超出" : "剩余";
  return `${format(used)} / ${format(limit)} · ${remainingLabel} ${format(Math.abs(remaining))}`;
}

function metricHtml(metric) {
  const percent = Number.isFinite(metric.percent) ? Math.max(0, Math.min(100, metric.percent)) : null;
  const bar = percent == null ? "" : `<div class="bar"><i data-percent="${percent}"></i></div>`;
  const valueText = metric.value ? quotaSummary(metric.value) : "";
  const resetText = metric.resetIn || metric.reset_in || "";
  const right = valueText || (resetText ? `重置: ${resetText}` : "");
  const detail = valueText && resetText ? `<div class="metric-sub">重置: ${escapeHtml(resetText)}</div>` : "";
  return `<div class="metric">
    <div class="metric-top"><span>${escapeHtml(metric.label)}</span><span>${escapeHtml(right)}</span></div>
    ${bar}
    ${detail}
  </div>`;
}

function balanceHtml(balance) {
  const currency = balance.currency ? ` ${balance.currency}` : "";
  return `<div class="amount">
    <div class="amount-label" title="${escapeHtml(balance.label)}">${escapeHtml(balance.label)}</div>
    <div class="amount-value">${escapeHtml(balance.value)}${escapeHtml(currency)}</div>
  </div>`;
}

function refreshHint(config, snapshot) {
  if (navigation.visitOnly.includes(config.id)) return "访问时更新";
  const minutes = extensionSettings.autoRefreshMinutes;
  if (!minutes || !supportsAutoRetry) return "";
  const plan = autoRefreshPlan(config, snapshot, minutes);
  if (plan.waitingForLogin) return "定时刷新已暂停，检查成功后恢复";
  if (plan.retryAt > Date.now()) return `已降低刷新频率 · ${checkTime(plan.retryAt)} 后自动重试`;
  return "";
}

function providerCardHtml(config, snapshot = {}) {
  const health = snapshotHealth(snapshot);
  const healthy = health.group === "ok";
  const avatar = String(config.name || "P").trim().slice(0, 1).toUpperCase() || "P";
  const balances = snapshot.balances || [];
  const balanceKeys = new Set(balances.map((item) => `${item.key}|${item.label}|${item.value}`));
  const usage = snapshot.usage?.length
    ? snapshot.usage
    : (snapshot.metrics || []).filter((item) => !balanceKeys.has(`${item.key}|${item.label}|${item.value}`));
  const links = (snapshot.links || config.links || []).filter(link => link.url !== config.targetUrl);
  const hasData = balances.length || usage.length;
  const hint = refreshHint(config, snapshot);
  const guidance = {
    login: config.refreshOnVisit || navigation.visitOnly.includes(config.id)
      ? "请打开站点登录，保持页面可见，插件会自动检查。"
      : "请打开站点登录，再点击「重新检查」。",
    visit: "请先打开站点，保持页面可见后重新检查。"
  }[health.group] || (snapshot.errorCode === "PERMISSION_REQUIRED" ? "请在扩展设置中允许访问此站点。" : snapshot.error);
  if (compact) {
    const values = (balances.length ? balances : usage).map(item =>
      [item.label, item.value, item.currency].filter(value => value != null && value !== "").join(" ")).join(" · ");
    const summary = values ? `${healthy ? "" : "上次成功 · "}${values}` : guidance || "暂无数据";
    return `<article class="balance-row" data-card="${escapeHtml(config.id)}">
      <button class="balance-name" data-open="${escapeHtml(config.id)}" title="打开 ${escapeHtml(config.name)}">${escapeHtml(config.name)}</button>
      <span class="status ${health.group}" title="${escapeHtml(guidance || hint)}">${escapeHtml(health.label)}</span>
      <span class="balance-summary" title="${escapeHtml(summary)}">${escapeHtml(summary)}</span>
      <time title="上次成功 ${checkTime(snapshot.updatedAt)}">${checkTime(snapshot.checkedAt)}</time>
      <button data-refresh-provider="${escapeHtml(config.id)}" aria-label="刷新 ${escapeHtml(config.name)}">刷新</button>
    </article>`;
  }
  return `<article class="provider-card" data-card="${escapeHtml(config.id)}">
      <div class="card-head">
        <div class="provider-identity">
          <span class="provider-avatar" aria-hidden="true">${escapeHtml(avatar)}</span>
          <div class="provider-heading">
            <div class="provider-name">${escapeHtml(config.name)}</div>
            <div class="provider-meta">成功 ${checkTime(snapshot.updatedAt)} · 检查 ${checkTime(snapshot.checkedAt)}</div>
            ${hint ? `<div class="provider-meta">${escapeHtml(hint)}</div>` : ""}
            ${config.note ? `<div class="provider-note" title="${escapeHtml(config.note)}">${escapeHtml(config.note)}</div>` : ""}
          </div>
        </div>
        <span class="status ${health.group}">${escapeHtml(health.label)}</span>
      </div>
      ${healthy ? `<div class="recommendation ${escapeHtml(snapshot.recommendation || "watch")}">${escapeHtml(recommendationLabel(snapshot.recommendation))}</div>`
        : hasData ? '<div class="recommendation watch">本次未更新，以下为上次成功的数据</div>' : ""}
      ${balances.length ? `<div class="amount-grid">${balances.map(balanceHtml).join("")}</div>` : ""}
      ${usage.length ? `<div class="section-title">用量 / 订阅</div><div class="metrics">${usage.map(metricHtml).join("")}</div>` : ""}
      ${guidance ? `<div class="error" title="${escapeHtml(snapshot.error)}">${escapeHtml(guidance)}</div>` : ""}
      <div class="actions">
        <button class="primary" data-open="${escapeHtml(config.id)}">打开站点</button>
        <button data-refresh-provider="${escapeHtml(config.id)}">${healthy ? "刷新" : "重新检查"}</button>
        ${links.map((link) => `<a class="button" href="${escapeHtml(link.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(link.label)}</a>`).join("")}
        <button data-copy="${escapeHtml(config.id)}" title="复制 Provider URL">复制 URL</button>
      </div>
    </article>`;
}

function syncGroupCollapseState(groups) {
  const shouldCollapse = extensionSettings.collapseProviderGroupsByDefault !== false;
  const currentNames = new Set(groups.map((group) => group.name));
  for (const groupName of collapsedGroups) {
    if (!currentNames.has(groupName)) collapsedGroups.delete(groupName);
  }

  if (!groupCollapseInitialized || groupCollapseDefault !== shouldCollapse) {
    collapsedGroups.clear();
    if (shouldCollapse) groups.slice(1).forEach((group) => collapsedGroups.add(group.name));
    groupCollapseInitialized = true;
    groupCollapseDefault = shouldCollapse;
  } else if (shouldCollapse) {
    groups.forEach((group, index) => {
      if (!knownGroupNames.has(group.name) && index > 0) collapsedGroups.add(group.name);
    });
  }
  knownGroupNames = currentNames;
}

function updateOverview() {
  const groups = new Map(snapshots.map(snapshot => [snapshot.id, snapshotHealth(snapshot).group]));
  const counts = { all: configs.length };
  for (const config of configs) {
    const key = groups.get(config.id) || "idle";
    counts[key] = (counts[key] || 0) + 1;
  }
  document.getElementById("open-login").hidden = !counts.login;
  document.querySelectorAll("[data-health]").forEach(button => {
    button.setAttribute("aria-pressed", String(healthFilter === button.dataset.health));
    button.querySelector("strong").textContent = counts[button.dataset.health] || 0;
  });
  for (const [field, id] of [["updatedAt", "overview-updated"], ["checkedAt", "overview-checked"]]) {
    const times = snapshots.map(snapshot => Date.parse(snapshot[field] || "")).filter(Number.isFinite);
    document.getElementById(id).textContent = checkTime(Math.max(...times));
  }
  return groups;
}

function render() {
  const { sites } = navigation;
  const root = document.getElementById("provider-list");
  const searching = providerSearchTerms(providerSearchQuery).length > 0;
  const balance = providerView === "balance";
  compactButton.hidden = !balance;
  compactButton.setAttribute("aria-pressed", String(compact));
  const mode = document.getElementById("navigation-only");
  mode.disabled = !providersLoaded || navigation.legacy;
  document.getElementById("worker-notice").hidden = !providersLoaded || !navigation.legacy;
  mode.checked = Boolean(navigation.navigationOnly);
  document.getElementById("channels").hidden = mode.checked;
  document.getElementById("providers-balance-tab").hidden = mode.checked;
  const recent = recentProviderConfigs(sites, recentVisits);
  const timeline = providerView === "recent" && !searching && recent.length > 0;
  const viewConfigs = balance ? configs : timeline ? recent : sites;
  let visibleConfigs = filterProvidersBySearch(viewConfigs, providerSearchQuery);
  if (balance) {
    const health = updateOverview();
    if (healthFilter !== "all") visibleConfigs = visibleConfigs.filter(config => (health.get(config.id) || "idle") === healthFilter);
  }
  const groups = providerView === "all" ? groupProviderConfigs(visibleConfigs) : [];
  if (!searching && providerView === "all") syncGroupCollapseState(groups);
  document.getElementById("monitor-panel").hidden = !balance;
  document.querySelector("main").classList.toggle("balance-view", balance);
  nav.update(navigation, recentVisits);
  nav.updatePins(!balance && !searching);
  root.setAttribute("aria-busy", String(!providersLoaded && !providersLoadError));
  if (!providersLoaded || !visibleConfigs.length) {
    const text = !providersLoaded ? (providersLoadError || "正在加载…")
      : searching || (balance && healthFilter !== "all") ? "没有匹配的站点" : balance ? "暂无监控站点" : "点击「收藏站点」添加你的第一个站点";
    root.innerHTML = `<div class="empty">${escapeHtml(text)}</div>`;
  } else if (balance) {
    const byId = new Map(snapshots.map(item => [item.id, item]));
    root.innerHTML = `<div class="${compact ? "balance-list" : "provider-grid"}">${visibleConfigs.map(config => providerCardHtml(config, byId.get(config.id))).join("")}</div>`;
  } else if (providerView === "recent") {
    const sections = new Map();
    for (const site of visibleConfigs) {
      const label = searching ? "全部站点搜索结果" : timeline ? visitPeriod(recentVisits[site.id]) : "暂无访问记录 · 全部站点";
      if (!sections.has(label)) sections.set(label, []);
      sections.get(label).push(site);
    }
    root.innerHTML = [...sections].map(([label, items]) => `<section><div class="nav-caption">${label}</div>
      <div class="site-list">${items.map(nav.row).join("")}</div></section>`).join("");
  } else {
    root.innerHTML = groups.map((group) => {
      const collapsed = !searching && collapsedGroups.has(group.name);
      return `<section class="provider-group ${collapsed ? "collapsed" : ""}" data-provider-group="${escapeHtml(group.name)}">
        <button class="provider-group-toggle" type="button" data-toggle-provider-group="${escapeHtml(group.name)}" aria-expanded="${!collapsed}" ${searching ? "disabled" : ""}>
          <span class="group-chevron" aria-hidden="true">${collapsed ? "▸" : "▾"}</span>
          <span class="provider-group-name">${escapeHtml(group.label)}</span>
          <span class="provider-group-count">${group.providers.length}</span>
        </button>
        <div class="site-list">${group.providers.map(nav.row).join("")}</div>
      </section>`;
    }).join("");
  }
  resultCount = searching || (balance && healthFilter !== "all")
    ? `${visibleConfigs.length} / ${viewConfigs.length} 个站点`
    : `${balance ? configs.length : sites.length} 个站点`;
  searchMeta.textContent = resultCount;
  applyBars(root);
  setControlsDisabled(activeOperation);
  if (selectedId) restoreSelection();
}

function applyBars(root) {
  root.querySelectorAll("[data-percent]").forEach(node => { node.style.width = `${node.dataset.percent}%`; });
}

const search = document.getElementById("provider-search");
const list = document.getElementById("provider-list");
const compactButton = document.getElementById("compact");
const searchMeta = document.getElementById("provider-search-meta");
let resultCount = "";
let statusVersion = 0;
let compact = localStorage.getItem("compactBalances") === "true";

list.addEventListener("click", async event => {
  const button = event.target.closest("button");
  if (!button) return;
  if (button.hasAttribute("data-toggle-provider-group")) {
    const groupName = button.dataset.toggleProviderGroup;
    const collapsed = !collapsedGroups.has(groupName);
    if (collapsed) collapsedGroups.add(groupName);
    else collapsedGroups.delete(groupName);
    button.closest("[data-provider-group]").classList.toggle("collapsed", collapsed);
    button.setAttribute("aria-expanded", String(!collapsed));
    button.querySelector(".group-chevron").textContent = collapsed ? "▸" : "▾";
  } else if (button.dataset.refreshProvider) {
    await refreshProvider(button.dataset.refreshProvider);
  } else if (button.dataset.copy) {
    const config = configs.find(item => item.id === button.dataset.copy);
    try {
      await navigator.clipboard.writeText(config.targetUrl);
      setMessage(`${config.name} URL 已复制`);
    } catch {
      setMessage("无法复制站点地址", true);
    }
  }
});

function updateCards(changed) {
  if (providerView !== "balance" || !changed.length) return;
  if (healthFilter !== "all") return render();
  updateOverview();
  const byId = new Map(changed.map(item => [item.id, item]));
  const configsById = new Map(configs.map(item => [item.id, item]));
  for (const card of list.querySelectorAll("[data-card]")) {
    const id = card.dataset.card;
    if (!byId.has(id)) continue;
    const template = document.createElement("template");
    template.innerHTML = providerCardHtml(configsById.get(id), byId.get(id));
    const replacement = template.content.firstElementChild;
    applyBars(replacement);
    replacement.querySelector("[data-refresh-provider]").disabled = activeOperation;
    card.replaceWith(replacement);
  }
  if (selectedId) restoreSelection();
}

function autoRefreshHint(settings) {
  const minutes = Number(settings?.autoRefreshMinutes || 0);
  if (!minutes) return "";
  if (settings?.lastAutoRefreshError) {
    return `后台刷新失败：${settings.lastAutoRefreshError}`;
  }
  const policy = settings?.autoRefreshTabPolicy === "allow-hidden-tabs"
    ? "可创建后台页"
    : settings?.autoRefreshTabPolicy === "api-only"
      ? "仅 API / HTTP"
      : "仅复用已打开页";
  if (settings?.lastAutoRefreshAt) {
    return `后台每 ${minutes} 分钟刷新 · ${policy} · 上次 ${new Date(settings.lastAutoRefreshAt).toLocaleTimeString()}`;
  }
  return `后台每 ${minutes} 分钟自动刷新 · ${policy}`;
}

async function loadStatus() {
  const version = ++statusVersion;
  const data = await sendMessage({ type: "providers:list" });
  if (version !== statusVersion) return;
  navigation = popupNavigation(data);
  configs = Array.isArray(data.configs) ? data.configs : [];
  snapshots = Array.isArray(data.providers) ? data.providers : [];
  extensionSettings = data.settings || {};
  supportsAutoRetry = data.supportsAutoRetry === true;
  recentVisits = normalizeRecentVisits(data.recentVisits);
  providersLoaded = true;
  providersLoadError = "";
  if (navigation.navigationOnly && providerView === "balance") selectProviderView(viewTabs[0]);
  else render();
  setRetryVisible(hasFailedSnapshots());
  if (!activeOperation) setMessage(autoRefreshHint(data.settings));
}

function detectedTypeLabel(type) {
  return ({ newapi: "NewAPI", sub2api: "Sub2API" })[type] || type || "Provider";
}

async function addCurrentPage() {
  const existing = providerForCurrentPage();
  if (activeOperation || !currentPage || (existing && existing.type !== "page")) return;
  activeOperation = true;
  setControlsDisabled(true);
  const hostname = new URL(currentPage.url).hostname;
  setMessage(`正在识别 ${hostname}...`);
  try {
    const origin = `${new URL(currentPage.url).origin}/*`;
    if (!await chrome.permissions.request({ origins: [origin] })) {
      throw new Error(`未获得站点访问权限：${origin}`);
    }
    const data = await sendMessage({ type: "providers:addCurrentPage", page: currentPage });
    await loadStatus();
    setMessage(data.upgraded
      ? `${data.provider.name} 已识别为 ${detectedTypeLabel(data.detectedType)}`
      : data.added
        ? `${data.provider.name} 已添加为 ${detectedTypeLabel(data.detectedType)}`
        : `${data.provider.name} 已在 Provider 中`);
  } catch (error) {
    setMessage(error.message || "当前页面添加失败", true);
  } finally {
    activeOperation = false;
    setControlsDisabled(false);
  }
}

if (chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "session" && !document.getElementById("cancel-refresh").hidden && changes.providerRefreshRun?.newValue?.state === "running") {
      showRefreshProgress(changes.providerRefreshRun.newValue);
    }
    if (area !== "local") return;
    if (changes.providerConfigs || changes.siteNavigation) {
      loadStatus().catch((error) => nav.notify(error.message, true));
      return;
    }
    if (changes.providerRecentVisits) {
      recentVisits = normalizeRecentVisits(changes.providerRecentVisits.newValue);
      if (providerView !== "balance") render();
    }
    if (!changes.providerSnapshots || !configs.length) return;
    const next = changes.providerSnapshots.newValue || {};
    const changed = [];
    const old = new Map(snapshots.map(item => [item.id, item]));
    snapshots = configs.map(config => {
      const snapshot = snapshotForConfig(config, next[config.id]) || { id: config.id, name: config.name, status: "idle" };
      const previous = old.get(config.id);
      if (["checkedAt", "updatedAt", "status", "error", "errorCode"].some(field => previous?.[field] !== snapshot[field])) {
        changed.push(snapshot);
      }
      return snapshot;
    });
    updateCards(changed);
    if (!activeOperation) {
      setRetryVisible(hasFailedSnapshots());
      if (changed.length) showCheckResult(changed);
    }
  });
}

async function refreshProvider(providerId) {
  if (activeOperation) return;
  activeOperation = true;
  setControlsDisabled(true);
  try {
    await refreshProviderInternal(providerId);
  } finally {
    activeOperation = false;
    setControlsDisabled(false);
    setRetryVisible(hasFailedSnapshots());
  }
}

async function refreshProviderInternal(providerId) {
  const config = configs.find((item) => item.id === providerId);
  setControlsDisabled(true);
  setMessage(`正在刷新 ${config.name}`);
  try {
    const data = await sendMessage({ type: "providers:refresh", providerId });
    if (!configs.includes(config)) return;
    snapshots = snapshots.map(item => item.id === providerId ? data.provider : item);
    updateCards([data.provider]);
    showCheckResult([data.provider]);
  } catch (error) {
    await loadStatus();
    setMessage(error.message || `${config.name} 刷新失败`, true);
  }
}

async function refreshAll() {
  if (activeOperation) return;
  activeOperation = true;
  setControlsDisabled(true);
  setRetryVisible(false);
  setCancelVisible(true);
  setMessage("正在并行刷新所有 provider...");
  try {
    const data = await sendMessage({ type: "providers:refreshAll" });
    // A site may have been edited since its result was collected.
    await loadStatus();
    showCheckResult(data.providers || [], data.cancelled);
  } catch (error) {
    await loadStatus();
    setMessage(error.message || "刷新失败", true);
  } finally {
    activeOperation = false;
    setControlsDisabled(false);
    setCancelVisible(false);
    setRetryVisible(hasFailedSnapshots());
  }
}

async function retryFailed() {
  if (activeOperation) return;
  activeOperation = true;
  setControlsDisabled(true);
  setRetryVisible(false);
  setCancelVisible(true);
  setMessage("正在重试失败 provider...");
  try {
    const data = await sendMessage({ type: "providers:refreshFailed" });
    if (!data.started) {
      setMessage("当前没有可重试的失败 provider");
      return;
    }
    // A site may have been edited since its result was collected.
    await loadStatus();
    showCheckResult(data.providers || [], data.cancelled);
  } catch (error) {
    await loadStatus();
    setMessage(error.message || "重试失败", true);
  } finally {
    activeOperation = false;
    setControlsDisabled(false);
    setCancelVisible(false);
    setRetryVisible(hasFailedSnapshots());
  }
}

async function cancelRefresh() {
  if (!activeOperation) return;
  const button = document.getElementById("cancel-refresh");
  button.disabled = true;
  try {
    const result = await sendMessage({ type: "providers:cancelRefresh" });
    setMessage(result.cancelled ? "正在取消刷新..." : "当前没有运行中的刷新任务");
  } catch (error) {
    button.disabled = false;
    setMessage(error.message || "取消刷新失败", true);
  }
}

document.querySelectorAll("[data-health]").forEach(button => {
  button.addEventListener("click", () => {
    healthFilter = button.dataset.health;
    render();
    document.getElementById("provider-list").scrollTop = 0;
  });
});
document.getElementById("refresh-all").addEventListener("click", refreshAll);
document.getElementById("retry-failed").addEventListener("click", retryFailed);
document.getElementById("cancel-refresh").addEventListener("click", cancelRefresh);
let navigation = popupNavigation();
const nav = createNavigation({
  sendMessage, escapeHtml, render,
  async showAdded(id, visited) {
    clearSearch();
    await loadStatus();
    selectProviderView(viewTabs[visited ? 0 : 1]);
    const group = navigation.sites.find(site => site.id === id)?.group;
    if (!visited && collapsedGroups.delete(group)) render();
    const button = [...document.querySelectorAll(".site-row [data-open]")].find(node => node.dataset.open === id);
    button?.focus();
  }
});
document.getElementById("add-bookmark").addEventListener("click", () => nav.add(currentPage));
const viewTabs = [...document.querySelectorAll("[data-provider-view]")];
function selectProviderView(tab) {
  selectedId = "";
  providerView = tab.dataset.providerView;
  nav.notify("");
  viewTabs.forEach((item) => {
    const selected = item === tab;
    item.setAttribute("aria-selected", String(selected));
    item.tabIndex = selected ? 0 : -1;
  });
  document.getElementById("provider-list").setAttribute("aria-labelledby", tab.id);
  render();
  document.getElementById("provider-list").scrollTop = 0;
}
viewTabs.forEach((tab, index) => {
  tab.addEventListener("click", () => selectProviderView(tab));
  tab.addEventListener("keydown", (event) => {
    const visibleTabs = viewTabs.filter(item => !item.hidden);
    const nextIndex = ({
      ArrowRight: (index + 1) % visibleTabs.length,
      ArrowLeft: (index + visibleTabs.length - 1) % visibleTabs.length,
      Home: 0,
      End: visibleTabs.length - 1
    })[event.key];
    if (nextIndex == null) return;
    event.preventDefault();
    visibleTabs[nextIndex].focus();
    selectProviderView(visibleTabs[nextIndex]);
  });
});
const clearSearch = bindProviderSearch(search, value => {
  selectedId = "";
  providerSearchQuery = value;
  render();
  document.getElementById("provider-list").scrollTop = 0;
});

document.getElementById("add-current-page").addEventListener("click", addCurrentPage);
function resultButtons() {
  return [...list.querySelectorAll("[data-open]")].filter(button => !button.closest(".collapsed"));
}

function restoreSelection() {
  const buttons = resultButtons();
  selectResult(buttons, buttons.findIndex(button => button.dataset.open === selectedId));
}

function selectResult(buttons = [], index = -1) {
  const button = buttons[index];
  list.querySelector(".key-selected")?.classList.remove("key-selected");
  selectedId = button?.dataset.open || "";
  button?.classList.add("key-selected");
  searchMeta.textContent = button
    ? `${index + 1} / ${buttons.length} · ${navigation.sites.find(site => site.id === selectedId)?.name || ""}`
    : resultCount;
}

search.addEventListener("blur", () => selectResult());
search.addEventListener("keydown", event => {
  if (event.isComposing || event.keyCode === 229 || event.altKey) return;
  if (event.key === "Escape" && (search.value || selectedId)) {
    event.preventDefault();
    selectResult();
    clearSearch();
    return;
  }
  if (!["ArrowDown", "ArrowUp", "Enter"].includes(event.key)) return;
  const buttons = resultButtons();
  if (!buttons.length) return;
  event.preventDefault();
  const index = buttons.findIndex(button => button.dataset.open === selectedId);
  if (event.key === "Enter") {
    if (!event.repeat) nav.activate(buttons[Math.max(0, index)].dataset.open, event.ctrlKey || event.metaKey);
    return;
  }
  const next = event.key === "ArrowDown" ? (index + 1) % buttons.length : (index <= 0 ? buttons.length : index) - 1;
  selectResult(buttons, next);
  buttons[next].scrollIntoView({ block: "nearest" });
});

compactButton.addEventListener("click", () => {
  compact = !compact;
  localStorage.setItem("compactBalances", String(compact));
  render();
});

const bulkButtons = [document.getElementById("open-all"), document.getElementById("open-login")];
for (const button of bulkButtons) {
  button.addEventListener("click", async () => {
    bulkButtons.forEach(item => { item.disabled = true; });
    try {
      const { opened, skipped, failed } = await sendMessage({ type: "navigation:openProviders", loginOnly: button.id === "open-login" });
      setMessage(`已打开 ${opened} 个站点，跳过 ${skipped} 个已打开或重复的站点${failed ? `，${failed} 个打开失败` : ""}`, Boolean(failed));
    } catch (error) {
      setMessage(error.message, true);
    } finally {
      bulkButtons.forEach(item => { item.disabled = false; });
    }
  });
}
document.getElementById("channels").addEventListener("click", () => {
  chrome.tabs.create({ url: chrome.runtime.getURL("src/channels/channels.html") });
});
document.getElementById("options").addEventListener("click", () => chrome.runtime.openOptionsPage());

// Browser action popups need a fixed intrinsic width; full-tab previews can shrink.
chrome.tabs.getCurrent?.().then((tab) => {
  document.body.classList.toggle("tab-view", Boolean(tab));
}).catch(() => undefined);

nav.readTabs().catch(error => nav.notify(error.message, true));
Promise.all([loadStatus(), loadCurrentPage()])
  .then(() => restoreRefreshStatus())
  .catch((error) => {
    nav.notify(error.message, true);
    if (!providersLoaded) {
      providersLoadError = error.message || "Provider 加载失败";
      render();
    }
  });
