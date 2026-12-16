import { linksForConfig, normalizeProviderConfig } from "../shared/config.js";
import { summarizeChannelRefresh } from "../shared/channels.js";
import { autoRefreshPlan, badgeFromSnapshots, blankSnapshot, errorSnapshot, preservePreviousChannels, snapshotForConfig, snapshotHealth, snapshotNeedsRetry } from "../shared/snapshots.js";
import {
  exportProviderConfig,
  deleteProviderConfig,
  getExtensionSettings,
  getProviderConfigs,
  getRecentVisits,
  getMonitoredConfigs,
  getNavigation,
  navigationOnly,
  updateNavigation,
  getSnapshots,
  importProviderConfig,
  importProviderConfigs,
  markAutoRefreshCompleted,
  markAutoRefreshFailed,
  markAutoRefreshStarted,
  deleteSecret,
  saveExtensionSettings,
  saveProviderConfig,
  saveProviderConfigs,
  saveCurrentProviderSnapshot,
  sameCollectionSource,
  setSecret
} from "../shared/storage.js";
import {
  channelProviderConfigs,
  collectLocalSyncAuthSessions,
  collectProvider,
  detectProvider
} from "../providers/index.js";
import { clearProviderSessionHints } from "../providers/session_cache.js";
import { getRefreshRun } from "./refresh_job_store.js";
import { recoverRefreshRun, runRefreshBatch } from "./refresh_runner.js";
import { configsForObservedUrl, createVisitScheduler, syncVisitObserver as registerVisitObserver } from "./visit_observer.js";
import { createMessageCommandHandlers } from "./message_commands.js";
import { monitoredProviders, navigationSites } from "../shared/navigation.js";
import { openMissingSites, openSite } from "./navigation.js";
import { registerRecentVisitListeners } from "./recent_visits.js";

export const AUTO_REFRESH_ALARM = "providers:autoRefresh";

/** Keep refresh batches serialized so they cannot overwrite one session job. */
let refreshBatchFlight = null;
let refreshBatchCancelController = null;
const providerRefreshes = new Map();
let configMutationChain = Promise.resolve();

async function syncVisitObserver() {
  return registerVisitObserver(await getMonitoredConfigs("page-visit"));
}

/** Paint the toolbar badge; a hidden badge clears the text but keeps the tooltip. */
async function updateActionBadge(snapshots, { visible = true } = {}) {
  if (!globalThis.chrome?.action?.setBadgeText) return;
  if (!visible) {
    await chrome.action.setBadgeText({ text: "" });
    if (chrome.action.setTitle) {
      await chrome.action.setTitle({ title: "Provider Usage Hub" });
    }
    return;
  }
  const badge = badgeFromSnapshots(snapshots);
  await chrome.action.setBadgeText({ text: badge.text });
  if (chrome.action.setBadgeBackgroundColor) {
    await chrome.action.setBadgeBackgroundColor({ color: badge.color });
  }
  if (chrome.action.setTitle) {
    await chrome.action.setTitle({ title: badge.title });
  }
}

async function snapshotsFor(configs) {
  if (!configs.length) return {};
  const snapshots = await getSnapshots();
  return Object.fromEntries(configs.map(config => [config.id, snapshotForConfig(config, snapshots[config.id])]));
}

async function syncBadgeFromStorage() {
  const [configs, settings] = await Promise.all([getMonitoredConfigs(), getExtensionSettings()]);
  const snapshots = await snapshotsFor(configs);
  const list = configs.map((config) => snapshots[config.id] || blankSnapshot(config));
  await updateActionBadge(list, { visible: settings.showActionBadge !== false });
}

async function listProviders() {
  const all = await getProviderConfigs();
  const navigation = await getNavigation(all);
  const configs = monitoredProviders(all, navigation);
  const [snapshots, settings, recentVisits] = await Promise.all([
    snapshotsFor(configs), getExtensionSettings(), getRecentVisits()
  ]);
  const providers = configs.map((config) => snapshots[config.id] || blankSnapshot(config));
  return {
    providers, configs, settings, recentVisits, navigation,
    sites: navigationSites(all, navigation),
    supportsAutoRetry: true
  };
}

async function collectOne(config, previousSnapshot, context = {}) {
  if (context.cancelSignal?.aborted) throw new Error("刷新已取消");
  try {
    return preservePreviousChannels(await collectProvider(config, context), previousSnapshot);
  } catch (error) {
    if (context.cancelSignal?.aborted) throw error;
    return errorSnapshot(config, previousSnapshot, error, context);
  }
}

function contextCapability(context = {}) {
  if (context.tabPolicy === "allow-hidden-tabs") return 2;
  if (context.tabPolicy === "reuse-open-tabs") return 1;
  return 0;
}

async function collectOneExclusive(config, previousSnapshot, context = {}) {
  const existing = providerRefreshes.get(config.id);
  const capability = contextCapability(context);
  if (existing) {
    if (existing.capability >= capability && sameCollectionSource(existing.config, config)
      && existing.cancelSignal === context.cancelSignal) return existing.promise;
    try {
      await existing.promise;
    } catch {
      // A more capable refresh should still get its own attempt.
    }
    return collectOneExclusive(config, previousSnapshot, context);
  }
  const refresh = collectOne(config, previousSnapshot, context).finally(() => {
    if (providerRefreshes.get(config.id)?.promise === refresh) providerRefreshes.delete(config.id);
  });
  providerRefreshes.set(config.id, { promise: refresh, capability, config, cancelSignal: context.cancelSignal });
  return refresh;
}

async function mutateConfigs(work) {
  // Keep the whole logical mutation ordered, not just its storage write. Host
  // permissions are intentionally retained: permission requests happen in an
  // options-page user gesture, so asynchronously revoking a "stale" origin
  // here can race with another options page granting it for a new config.
  const run = configMutationChain.then(work);
  configMutationChain = run.then(() => undefined, () => undefined);
  return run;
}

async function refreshProvider(providerId) {
  const configs = await getMonitoredConfigs();
  const config = configs.find((item) => item.id === providerId);
  if (!config) throw new Error(`unknown provider: ${providerId}`);
  const snapshots = await snapshotsFor([config]);
  const snapshot = await collectOneExclusive(config, snapshots[providerId], {
    trigger: "manual",
    tabPolicy: "allow-hidden-tabs"
  });
  const saved = await saveCurrentProviderSnapshot(snapshot, config);
  if (!saved) throw new Error("站点配置或监控状态已改变，已忽略本次结果");
  await syncBadgeFromStorage();
  return saved;
}

async function testProvider(providerInput) {
  const configs = await getProviderConfigs();
  const config = typeof providerInput === "string"
    ? configs.find((item) => item.id === providerInput)
    : normalizeProviderConfig(providerInput);
  if (!config) throw new Error(`unknown provider: ${providerInput}`);
  const navigation = await getNavigation(configs);
  if (navigation.navigationOnly || navigation.paused.includes(config.id)) throw new Error("请先在插件弹窗关闭仅导航模式");
  return collectProvider(config, { trigger: "test", tabPolicy: "allow-hidden-tabs" });
}

function providerOrigin(value) {
  try {
    const parsed = new URL(value);
    return ["http:", "https:"].includes(parsed.protocol) ? parsed.origin : "";
  } catch {
    return "";
  }
}

function configForOrigin(configs, origin) {
  return (configs || []).find((config) => providerOrigin(config?.targetUrl) === origin) || null;
}

function providerNameForPage(page, parsed) {
  const title = String(page?.title || "").trim().replace(/\s+/g, " ");
  if (!title) return parsed.hostname.replace(/^www\./, "");
  const parts = title.split(/\s+[|·–—-]\s+/).filter(Boolean);
  const hostLabel = parsed.hostname.replace(/^www\./, "").split(".")[0].toLowerCase();
  const matching = parts.find((part) => part.toLowerCase().includes(hostLabel));
  return String(matching || parts.at(-1) || title).slice(0, 200);
}

function uniqueProviderId(configs, hostname) {
  const base = hostname.replace(/^www\./, "").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").slice(0, 110) || "provider";
  const ids = new Set((configs || []).map((config) => config.id));
  if (!ids.has(base)) return base;
  let suffix = 2;
  while (ids.has(`${base}-${suffix}`)) suffix += 1;
  return `${base}-${suffix}`;
}

function detectedSnapshotForProvider(snapshot, provider) {
  return {
    ...snapshot,
    id: provider.id,
    name: provider.name,
    type: provider.type,
    links: linksForConfig(provider),
    channels: (snapshot.channels || []).map((channel) => ({
      ...channel,
      providerId: provider.id,
      providerName: provider.name
    }))
  };
}

function detectedProviderTargetUrl(type, pageUrl, origin) {
  if (type === "newapi") {
    const parsed = new URL(pageUrl);
    if (parsed.pathname && parsed.pathname !== "/") {
      parsed.search = "";
      parsed.hash = "";
      return parsed.href;
    }
  }
  return new URL("/dashboard", origin).href;
}

async function addDetectedProvider(page) {
  const origin = providerOrigin(page?.url);
  if (!origin) throw new Error("当前页面不是可添加的 HTTP/HTTPS 网站");
  const parsed = new URL(page.url);
  const before = await getProviderConfigs();
  const existing = configForOrigin(before, origin);
  const navigation = await getNavigation(before);
  if (navigation.navigationOnly || navigation.paused.includes(existing?.id)) throw new Error("请先关闭仅导航模式");
  if (existing && existing.type !== "page") {
    return {
      provider: existing,
      snapshot: (await getSnapshots())[existing.id] || null,
      added: false,
      upgraded: false,
      detectedType: existing.type
    };
  }

  const probeConfig = normalizeProviderConfig({
    id: existing?.id || uniqueProviderId(before, parsed.hostname),
    name: existing?.name || providerNameForPage(page, parsed),
    type: "page",
    targetUrl: parsed.href,
    enabled: true,
    refreshOnVisit: true,
    rechargeRatio: 1,
    mode: "page"
  });
  const detected = await detectProvider(probeConfig, {
    trigger: "add-current-page",
    tabPolicy: "reuse-open-tabs"
  });
  if (!detected) {
    throw new Error("未识别为支持的 NewAPI/Sub2API 中转站，请确认当前页面已登录");
  }

  const savedResult = await mutateConfigs(async () => {
    const current = await getProviderConfigs();
    const duplicate = configForOrigin(current, origin);
    if (duplicate && duplicate.type !== "page") {
      return { provider: duplicate, added: false, upgraded: false };
    }
    const previous = duplicate || probeConfig;
    const provider = normalizeProviderConfig({
      id: duplicate?.id || uniqueProviderId(current, parsed.hostname),
      name: previous.name,
      group: previous.group || "",
      type: detected.type,
      targetUrl: detectedProviderTargetUrl(detected.type, parsed.href, origin),
      enabled: previous.enabled !== false,
      refreshOnVisit: previous.refreshOnVisit ?? true,
      rechargeRatio: previous.rechargeRatio ?? 1
    });
    return {
      provider: await saveProviderConfig(provider, { adoptBookmark: true }),
      added: !duplicate,
      upgraded: Boolean(duplicate)
    };
  });
  if (!savedResult.added && !savedResult.upgraded) {
    return { ...savedResult, snapshot: (await getSnapshots())[savedResult.provider.id] || null };
  }

  const snapshot = detectedSnapshotForProvider(detected.snapshot, savedResult.provider);
  await saveCurrentProviderSnapshot(snapshot, savedResult.provider);
  await syncVisitObserver();
  await syncBadgeFromStorage();
  return { ...savedResult, snapshot, detectedType: detected.type };
}

const scheduleVisit = createVisitScheduler(async (id, pageUrl) => {
  // A check started before a login redirect may still see the logged-out page.
  // Let it finish before sampling the page that triggered this visit.
  await providerRefreshes.get(id)?.promise.catch(() => undefined);
  // Recheck eligibility after waiting. A site may have been paused or removed.
  const configs = configsForObservedUrl(await getMonitoredConfigs("page-visit"), pageUrl);
  const config = configs.find(item => item.id === id);
  if (!config) return null;
  const previous = await snapshotsFor(configs);
  const snapshot = await collectOneExclusive(config, previous[id], {
    trigger: "page-visit",
    tabPolicy: "reuse-open-tabs"
  });
  return saveCurrentProviderSnapshot(snapshot, config);
});

async function refreshObservedProviders(pageUrl) {
  const configs = configsForObservedUrl(await getMonitoredConfigs("page-visit"), pageUrl);
  const saved = (await Promise.all(configs.map(config => scheduleVisit(config.id, pageUrl)))).filter(Boolean);
  if (saved.length) await syncBadgeFromStorage();
  return saved;
}

function observedPageUrl(message, sender) {
  const senderUrl = sender?.tab?.url;
  if (!senderUrl) return "";
  try {
    const senderParsed = new URL(senderUrl);
    const reported = new URL(message?.url || senderUrl);
    if (!["http:", "https:"].includes(senderParsed.protocol) || senderParsed.origin !== reported.origin) return "";
    return reported.href;
  } catch {
    return "";
  }
}

async function refreshAllProviders(context = {}) {
  const monitored = await batchConfigs(context);
  const previous = await snapshotsFor(monitored);
  const now = Date.now();
  const configs = context.trigger !== "auto" ? monitored : monitored.filter(config => {
    const plan = autoRefreshPlan(config, previous[config.id], context.autoRefreshMinutes);
    return !plan.waitingForLogin && (plan.retryAt == null || plan.retryAt <= now);
  });
  const controller = new AbortController();
  refreshBatchCancelController = controller;
  try {
    const providers = await runRefreshBatch({
      configs,
      previousSnapshots: previous,
      context,
      collect: collectOneExclusive,
      saveSnapshot: saveCurrentProviderSnapshot,
      cancelSignal: controller.signal
    });
    await syncBadgeFromStorage();
    return providers;
  } finally {
    if (refreshBatchCancelController === controller) refreshBatchCancelController = null;
  }
}

async function batchConfigs(context) {
  const configs = await getMonitoredConfigs(context.trigger);
  return context.resumeIds ? configs.filter(config => context.resumeIds.has(config.id)) : configs;
}

async function failedProviderConfigs(context, { channelsOnly = false } = {}) {
  const allConfigs = await batchConfigs(context);
  const configs = channelsOnly ? channelProviderConfigs(allConfigs) : allConfigs;
  if (context.resumeIds) return configs;
  const snapshots = await snapshotsFor(configs);
  const run = await getRefreshRun();
  const failedIds = new Set(
    Object.entries(run?.providers || {})
      .filter(([, state]) => state?.state === "complete" && state.snapshotStatus && state.snapshotStatus !== "ok")
      .map(([id]) => id)
  );
  return configs.filter((config) => {
    const snapshot = snapshots[config.id];
    return snapshotNeedsRetry(snapshot, { channelsOnly }) || (!snapshot && failedIds.has(config.id));
  });
}

async function refreshFailedProviders(context = {}) {
  const configs = await failedProviderConfigs(context);
  if (!configs.length && !context.resumeIds) return { providers: [], started: false, cancelled: false };
  const previous = await snapshotsFor(configs);
  const controller = new AbortController();
  refreshBatchCancelController = controller;
  try {
    const providers = await runRefreshBatch({
      configs,
      previousSnapshots: previous,
      context,
      collect: collectOneExclusive,
      saveSnapshot: saveCurrentProviderSnapshot,
      cancelSignal: controller.signal
    });
    await syncBadgeFromStorage();
    const run = await getRefreshRun();
    return { providers, started: true, cancelled: run?.state === "cancelled" };
  } finally {
    if (refreshBatchCancelController === controller) refreshBatchCancelController = null;
  }
}

async function refreshFailedChannelProviders(context = {}) {
  const configs = await failedProviderConfigs(context, { channelsOnly: true });
  if (!configs.length && !context.resumeIds) {
    return { providers: [], summary: summarizeChannelRefresh([]), started: false, cancelled: false };
  }
  const previous = await snapshotsFor(configs);
  const controller = new AbortController();
  refreshBatchCancelController = controller;
  try {
    const providers = await runRefreshBatch({
      configs,
      previousSnapshots: previous,
      context,
      collect: collectOneExclusive,
      saveSnapshot: saveCurrentProviderSnapshot,
      cancelSignal: controller.signal
    });
    await syncBadgeFromStorage();
    const run = await getRefreshRun();
    return {
      providers,
      summary: summarizeChannelRefresh(providers),
      started: true,
      cancelled: run?.state === "cancelled"
    };
  } finally {
    if (refreshBatchCancelController === controller) refreshBatchCancelController = null;
  }
}

async function refreshChannelProviders(context = {}) {
  const configs = channelProviderConfigs(await batchConfigs(context));
  const previous = await snapshotsFor(configs);
  const controller = new AbortController();
  refreshBatchCancelController = controller;
  try {
    const providers = await runRefreshBatch({
      configs,
      previousSnapshots: previous,
      context,
      collect: collectOneExclusive,
      saveSnapshot: saveCurrentProviderSnapshot,
      cancelSignal: controller.signal
    });
    await syncBadgeFromStorage();
    const run = await getRefreshRun();
    return {
      providers,
      summary: summarizeChannelRefresh(providers),
      cancelled: run?.state === "cancelled"
    };
  } finally {
    if (refreshBatchCancelController === controller) refreshBatchCancelController = null;
  }
}

function cancelRefreshBatch() {
  if (!refreshBatchCancelController) return false;
  refreshBatchCancelController.abort();
  return true;
}

async function runExclusiveRefresh(scope, context, work) {
  const capability = contextCapability(context);
  if (refreshBatchFlight) {
    if (refreshBatchFlight.scope === scope && refreshBatchFlight.capability >= capability) {
      return refreshBatchFlight.promise;
    }
    try {
      await refreshBatchFlight.promise;
    } catch {
      // A queued refresh should still get its own attempt.
    }
    return runExclusiveRefresh(scope, context, work);
  }
  const refresh = work(context)
    .finally(() => {
      if (refreshBatchFlight?.promise === refresh) refreshBatchFlight = null;
    });
  refreshBatchFlight = { promise: refresh, capability, scope };
  return refresh;
}

async function refreshAllProvidersExclusive(context = {}) {
  return runExclusiveRefresh(context.trigger === "auto" ? "auto" : "all", context, refreshAllProviders);
}

async function refreshFailedProvidersExclusive(context = {}) {
  return runExclusiveRefresh("retry", context, refreshFailedProviders);
}

async function refreshChannelProvidersExclusive(context = {}) {
  return runExclusiveRefresh("channels", context, refreshChannelProviders);
}

async function refreshFailedChannelProvidersExclusive(context = {}) {
  return runExclusiveRefresh("channels-retry", context, refreshFailedChannelProviders);
}

export async function syncAutoRefreshAlarm(settingsInput) {
  if (!globalThis.chrome?.alarms?.create) return null;
  const settings = settingsInput || await getExtensionSettings();
  await chrome.alarms.clear(AUTO_REFRESH_ALARM);
  if (!settings.autoRefreshMinutes || await navigationOnly()) return { enabled: false, periodMinutes: 0 };
  // First fire after one full period so enabling does not immediately open tabs.
  await chrome.alarms.create(AUTO_REFRESH_ALARM, {
    delayInMinutes: settings.autoRefreshMinutes,
    periodInMinutes: settings.autoRefreshMinutes
  });
  return { enabled: true, periodMinutes: settings.autoRefreshMinutes };
}

async function runAutoRefresh(contextInput = null, scheduledTime = Date.now()) {
  if (await navigationOnly()) return;
  if (!contextInput && !(await getExtensionSettings()).autoRefreshMinutes) return;
  const settings = await markAutoRefreshStarted();
  try {
    const now = Date.now();
    const context = {
      trigger: "auto",
      resumeIds: contextInput?.resumeIds,
      tabPolicy: contextInput?.tabPolicy ?? settings.autoRefreshTabPolicy,
      autoRefreshMinutes: settings.autoRefreshMinutes,
      // Anchor backoff to the alarm, so time spent collecting doesn't cost
      // the provider an extra interval. Ignore stale timestamps after sleep.
      autoStartedAt: now - scheduledTime < settings.autoRefreshMinutes * 60_000
        ? scheduledTime : now
    };
    const providers = await refreshAllProvidersExclusive(context);
    return { providers, settings: await markAutoRefreshCompleted() };
  } catch (error) {
    await markAutoRefreshFailed(error);
    throw error;
  }
}

async function bootstrap() {
  await syncVisitObserver();
  await syncBadgeFromStorage();
  await syncAutoRefreshAlarm();
}

registerRecentVisitListeners();

chrome.runtime.onInstalled.addListener(async () => {
  const data = await chrome.storage.local.get("providerConfigs");
  if (!Array.isArray(data.providerConfigs)) {
    await saveProviderConfigs((await getProviderConfigs()).map(normalizeProviderConfig));
  }
  // Persist defaults so options/UI can read a concrete interval after install.
  await saveExtensionSettings(await getExtensionSettings());
  await bootstrap();
});

chrome.runtime.onStartup?.addListener?.(() => {
  bootstrap().catch(() => undefined);
});

if (globalThis.chrome?.alarms?.onAlarm) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm?.name !== AUTO_REFRESH_ALARM) return;
    return runAutoRefresh(null, alarm.scheduledTime).catch(() => undefined);
  });
}

const messageHandlers = createMessageCommandHandlers({
  openSite,
  async openProviders(loginOnly) {
    const configs = await getMonitoredConfigs();
    if (!loginOnly) return openMissingSites(configs);
    const snapshots = await snapshotsFor(configs);
    return openMissingSites(configs.filter(config => snapshotHealth(snapshots[config.id]).group === "login"));
  },
  updateNavigation,
  getMonitoredConfigs,
  listProviders,
  refreshProvider,
  refreshAllProvidersExclusive,
  refreshFailedProvidersExclusive,
  getRefreshRun,
  cancelRefreshBatch,
  refreshChannelProvidersExclusive,
  refreshFailedChannelProvidersExclusive,
  getExtensionSettings,
  saveExtensionSettings,
  syncAutoRefreshAlarm,
  getProviderConfigs,
  collectLocalSyncAuthSessions,
  mutateConfigs,
  saveProviderConfigs,
  syncVisitObserver,
  syncBadgeFromStorage,
  saveProviderConfig,
  importProviderConfig,
  importProviderConfigs,
  deleteProviderConfig,
  clearProviderSessionHints,
  exportProviderConfig,
  testProvider,
  addDetectedProvider,
  observedPageUrl,
  refreshObservedProviders,
  setSecret,
  deleteSecret
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const run = async () => {
    const command = messageHandlers[message?.type];
    if (!command) throw new Error(`unknown message type: ${message?.type}`);
    return command(message, sender);
  };
  run().then(
    (value) => sendResponse({ ok: true, ...value }),
    (error) => sendResponse({ ok: false, error: error?.message || String(error) })
  );
  return true;
});

// A Manifest V3 worker can stop between provider steps. Session-backed progress
// lets a fresh worker continue a recent run without repeating completed sources.
recoverRefreshRun((context, run) => {
  context.resumeIds = new Set(Object.keys(run.providers || {}));
  if (context.trigger === "auto") return runAutoRefresh(context);
  if (context.trigger === "manual-retry") return refreshFailedProvidersExclusive(context);
  if (context.trigger === "manual-channels-retry") return refreshFailedChannelProvidersExclusive(context);
  if (context.trigger === "manual-channels") return refreshChannelProvidersExclusive(context);
  return refreshAllProvidersExclusive(context);
}).catch(() => undefined);
