import {
  DEFAULT_PROVIDER_CONFIGS,
  isBuiltinProviderId,
  normalizeProviderConfig,
  normalizeProviderConfigs
} from "./config.js";
import { TAB_POLICIES, TAB_POLICY_VALUES } from "../providers/runtime.js";
import { configsForVisit, normalizeRecentVisits, visitOrigin } from "./recent_visits.js";
import { changeNavigation, monitoredProviders, navigationState } from "./navigation.js";

const NAVIGATION_KEY = "siteNavigation";
const CONFIG_KEY = "providerConfigs";
const SNAPSHOT_KEY = "providerSnapshots";
const SECRETS_KEY = "secrets";
const SETTINGS_KEY = "extensionSettings";
const RECENT_VISITS_KEY = "providerRecentVisits";

let storageMutationChain = Promise.resolve();

function withStorageMutationLock(work) {
  const run = storageMutationChain.then(work, work);
  storageMutationChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

/** 0 disables background refresh. Chrome alarms require period >= 1 minute. */
export const AUTO_REFRESH_MINUTES_OPTIONS = [0, 15, 30, 60, 120, 360];
export const DEFAULT_EXTENSION_SETTINGS = {
  autoRefreshMinutes: 30,
  autoRefreshTabPolicy: TAB_POLICIES.REUSE_OPEN_TABS,
  collapseProviderGroupsByDefault: true,
  showActionBadge: true,
  preferredChannelModel: "",
  lastAutoRefreshAt: null,
  lastAutoRefreshAttemptAt: null,
  lastAutoRefreshError: null
};

export function normalizeExtensionSettings(raw = {}) {
  const minutes = Number(raw?.autoRefreshMinutes);
  return {
    autoRefreshMinutes: AUTO_REFRESH_MINUTES_OPTIONS.includes(minutes)
      ? minutes
      : DEFAULT_EXTENSION_SETTINGS.autoRefreshMinutes,
    autoRefreshTabPolicy: TAB_POLICY_VALUES.includes(raw?.autoRefreshTabPolicy)
      ? raw.autoRefreshTabPolicy
      : DEFAULT_EXTENSION_SETTINGS.autoRefreshTabPolicy,
    collapseProviderGroupsByDefault: raw?.collapseProviderGroupsByDefault !== false,
    showActionBadge: raw?.showActionBadge !== false,
    preferredChannelModel: raw?.preferredChannelModel
      ? String(raw.preferredChannelModel).slice(0, 160)
      : "",
    lastAutoRefreshAt: raw?.lastAutoRefreshAt ? String(raw.lastAutoRefreshAt) : null,
    lastAutoRefreshAttemptAt: raw?.lastAutoRefreshAttemptAt ? String(raw.lastAutoRefreshAttemptAt) : null,
    lastAutoRefreshError: raw?.lastAutoRefreshError ? String(raw.lastAutoRefreshError).slice(0, 500) : null
  };
}

/**
 * Built-ins keep type/mode/id fixed, but users may customize
 * name, group, targetUrl, secondaryUrls, and enabled (e.g. OpenCode workspace).
 */
export function mergeBuiltinConfig(defaultConfig, stored) {
  if (!stored || typeof stored !== "object") {
    return normalizeProviderConfig(defaultConfig);
  }
  const secondaryUrls = Array.isArray(stored.secondaryUrls)
    ? stored.secondaryUrls
    : Array.isArray(stored.secondary_urls)
      ? stored.secondary_urls
      : defaultConfig.secondaryUrls;
  const name = stored.name != null && String(stored.name).trim() !== ""
    ? String(stored.name)
    : defaultConfig.name;
  const targetUrl = stored.targetUrl || stored.target_url || defaultConfig.targetUrl;
  return normalizeProviderConfig({
    ...defaultConfig,
    id: defaultConfig.id,
    type: defaultConfig.type,
    mode: defaultConfig.mode,
    enabled: stored.enabled ?? defaultConfig.enabled,
    refreshOnVisit: stored.refreshOnVisit ?? defaultConfig.refreshOnVisit,
    rechargeRatio: stored.rechargeRatio ?? stored.recharge_ratio ?? defaultConfig.rechargeRatio,
    group: stored.group ?? defaultConfig.group ?? "",
    note: stored.note ?? defaultConfig.note ?? "",
    name,
    targetUrl,
    secondaryUrls
  });
}

function normalizeStoredConfigs(configs) {
  const rawConfigs = Array.isArray(configs) ? configs : [];
  const builtinDefaults = new Map(DEFAULT_PROVIDER_CONFIGS.map((config) => [config.id, config]));
  const seenBuiltins = new Set();
  const ordered = [];
  for (const rawConfig of rawConfigs) {
    if (!rawConfig || typeof rawConfig !== "object") continue;
    const defaultConfig = builtinDefaults.get(rawConfig.id);
    if (!defaultConfig) {
      ordered.push(rawConfig);
      continue;
    }
    if (seenBuiltins.has(defaultConfig.id)) continue;
    seenBuiltins.add(defaultConfig.id);
    ordered.push(mergeBuiltinConfig(defaultConfig, rawConfig));
  }
  for (const defaultConfig of DEFAULT_PROVIDER_CONFIGS) {
    if (!seenBuiltins.has(defaultConfig.id)) ordered.push(mergeBuiltinConfig(defaultConfig, null));
  }
  return normalizeProviderConfigs(ordered);
}

function normalizeImportedProviders(providers, allowBuiltins = false) {
  if (!Array.isArray(providers) || !providers.length) throw new Error("Provider import is empty");
  const ids = new Set();
  return providers.map((provider) => {
    const normalized = normalizeProviderConfig(provider);
    if (isBuiltinProviderId(normalized.id) && !allowBuiltins) {
      throw new Error(`Built-in provider cannot be replaced: ${normalized.id}`);
    }
    if (ids.has(normalized.id)) throw new Error(`Duplicate provider id in import: ${normalized.id}`);
    ids.add(normalized.id);
    return {
      config: normalized,
      noteProvided: Object.prototype.hasOwnProperty.call(provider, "note")
    };
  });
}

function planProviderImport(current, importedEntries, mode) {
  if (!["merge", "replace"].includes(mode)) throw new Error("Provider import mode must be merge or replace");
  const currentAllById = new Map(current.map((config) => [config.id, config]));
  const imported = importedEntries.map(({ config, noteProvided }) => {
    const existing = currentAllById.get(config.id);
    return mode === "merge" && existing && !noteProvided
      ? { ...config, note: existing.note || "" }
      : config;
  });
  const currentCustom = current.filter((config) => !isBuiltinProviderId(config.id));
  const currentById = new Map(currentCustom.map((config) => [config.id, config]));
  const importedById = new Map(imported.map((provider) => [provider.id, provider]));
  const currentBuiltins = current.filter((config) => isBuiltinProviderId(config.id));
  let merged;
  if (mode === "replace") {
    merged = [
      ...currentBuiltins.map((config) => importedById.get(config.id) || config),
      ...imported.filter((provider) => !isBuiltinProviderId(provider.id))
    ];
  } else {
    merged = current.map((config) => importedById.get(config.id) || config);
    for (const provider of imported) {
      if (!current.some((config) => config.id === provider.id)) merged.push(provider);
    }
  }
  const normalized = normalizeStoredConfigs(merged);
  const added = imported.filter((provider) => !currentById.has(provider.id) && !isBuiltinProviderId(provider.id)).length;
  const unchanged = imported.filter((provider) => {
    const existing = currentById.get(provider.id);
    return existing && JSON.stringify(existing) === JSON.stringify(provider);
  }).length;
  return {
    configs: normalized,
    summary: {
      added,
      updated: imported.filter((provider) => !isBuiltinProviderId(provider.id)).length - added - unchanged,
      unchanged,
      removed: mode === "replace"
        ? currentCustom.filter((provider) => !importedById.has(provider.id)).length
        : 0,
      total: normalized.length
    }
  };
}

function storageGet(keys) {
  return chrome.storage.local.get(keys);
}

function storageSet(value) {
  return chrome.storage.local.set(value);
}

export async function getProviderConfigs() {
  const data = await storageGet(CONFIG_KEY);
  return normalizeStoredConfigs(data[CONFIG_KEY]);
}

export async function getNavigation(configs) {
  return navigationState((await storageGet(NAVIGATION_KEY))[NAVIGATION_KEY], configs);
}

export async function navigationOnly() {
  return (await storageGet(NAVIGATION_KEY))[NAVIGATION_KEY]?.navigationOnly === true;
}

export async function getMonitoredConfigs(trigger) {
  const configs = await getProviderConfigs();
  return monitoredProviders(configs, await getNavigation(configs), trigger);
}

async function navigationFields(configs) {
  const navigation = await getNavigation(configs);
  const visits = retainProviderVisits(await getRecentVisits(), [...configs, ...navigation.bookmarks]);
  return { [NAVIGATION_KEY]: navigation, [RECENT_VISITS_KEY]: visits };
}

export async function updateNavigation(change) {
  return withStorageMutationLock(async () => {
    const configs = await getProviderConfigs();
    const fields = await navigationFields(configs);
    const state = fields[NAVIGATION_KEY];
    const id = changeNavigation(state, configs, change);
    const visits = fields[RECENT_VISITS_KEY];
    if (change.action === "remove" || change.action === "forget") delete visits[id];
    if (change.action === "save" && !change.id && change.visited) visits[id] = Date.now();
    await storageSet(fields);
    return id;
  });
}

// Compare normalized inputs, not the final URL a provider redirected to.
export function sameCollectionSource(left, right) {
  return Boolean(left && right) && left.id === right.id && left.type === right.type
    && left.targetUrl === right.targetUrl && left.mode === right.mode
    && left.quotaPerUnit === right.quotaPerUnit && left.rechargeRatio === right.rechargeRatio
    && JSON.stringify(left.secondaryUrls) === JSON.stringify(right.secondaryUrls)
    && JSON.stringify(left.parserRules) === JSON.stringify(right.parserRules);
}

// Called under the mutation lock so the config and snapshot changes commit together.
async function commitConfigs(previous, next, fields = {}) {
  const before = new Map(previous.map(item => [item.id, item]));
  const keep = new Set(next.filter(item => sameCollectionSource(before.get(item.id), item)).map(item => item.id));
  const snapshots = await getSnapshots();
  if (Object.keys(snapshots).some(id => !keep.has(id))) {
    fields[SNAPSHOT_KEY] = Object.fromEntries(Object.entries(snapshots).filter(([id]) => keep.has(id)));
  }
  await storageSet({ ...fields, [CONFIG_KEY]: next });
}

export async function saveProviderConfigs(configs) {
  return withStorageMutationLock(async () => {
    const normalized = normalizeStoredConfigs(configs);
    await commitConfigs(await getProviderConfigs(), normalized, await navigationFields(normalized));
    return normalized;
  });
}

/** Upsert one provider: builtins merge editable fields; custom replaces fully. */
export async function saveProviderConfig(provider, { adoptBookmark = false } = {}) {
  return withStorageMutationLock(async () => {
    const configs = await getProviderConfigs();
    if (isBuiltinProviderId(provider?.id)) {
      const defaults = DEFAULT_PROVIDER_CONFIGS.find((item) => item.id === provider.id);
      if (!defaults) throw new Error(`unknown provider: ${provider.id}`);
      const next = configs.map((config) => (
        config.id === provider.id ? mergeBuiltinConfig(defaults, provider) : config
      ));
      const normalized = normalizeStoredConfigs(next);
      await commitConfigs(configs, normalized);
      return normalized.find((item) => item.id === provider.id);
    }
    const normalizedProvider = normalizeProviderConfig(provider);
    const index = configs.findIndex((item) => item.id === normalizedProvider.id);
    const next = [...configs];
    if (index >= 0) next[index] = normalizedProvider;
    else next.push(normalizedProvider);
    const normalized = normalizeStoredConfigs(next);
    const fields = {};
    if (adoptBookmark) {
      // Explicitly upgrading a saved site should keep its position and last visit.
      const navigation = await getNavigation(normalized);
      const id = normalizedProvider.id;
      const link = navigation.bookmarks.find(item => visitOrigin(item.targetUrl) === visitOrigin(normalizedProvider.targetUrl));
      if (link) {
        navigation.bookmarks = navigation.bookmarks.filter(item => item.id !== link.id);
        navigation.pinned = navigation.pinned.map(key => key === link.id ? id : key);
        navigation.aliases[id] = link.name;
        const visits = await getRecentVisits();
        if (visits[link.id]) visits[id] = Math.max(visits[id] || 0, visits[link.id]);
        delete visits[link.id];
        fields[NAVIGATION_KEY] = navigation;
        fields[RECENT_VISITS_KEY] = visits;
      }
    }
    await commitConfigs(configs, normalized, fields);
    return normalized.find((item) => item.id === normalizedProvider.id);
  });
}

export async function importProviderConfig(provider) {
  const [imported] = await importProviderConfigs([provider]);
  return imported;
}

export async function importProviderConfigs(providers, options = {}) {
  const mode = String(options.mode || "merge");
  const importedEntries = normalizeImportedProviders(providers, options.allowBuiltins === true);
  return withStorageMutationLock(async () => {
    const configs = await getProviderConfigs();
    const plan = planProviderImport(configs, importedEntries, mode);
    await commitConfigs(configs, plan.configs, await navigationFields(plan.configs));
    const result = importedEntries.map(({ config }) => plan.configs.find((item) => item.id === config.id));
    result.summary = plan.summary;
    return result;
  });
}

export async function previewProviderConfigs(providers, options = {}) {
  const mode = String(options.mode || "merge");
  const importedEntries = normalizeImportedProviders(providers, options.allowBuiltins === true);
  const configs = await getProviderConfigs();
  const plan = planProviderImport(configs, importedEntries, mode);
  return plan;
}

export async function deleteProviderConfig(providerId) {
  return withStorageMutationLock(async () => {
    const id = String(providerId || "");
    if (isBuiltinProviderId(id)) throw new Error(`Built-in provider cannot be deleted: ${id}`);
    const [configs, snapshots] = await Promise.all([getProviderConfigs(), getSnapshots()]);
    if (!configs.some((config) => config.id === id)) throw new Error(`unknown provider: ${id}`);
    const nextSnapshots = { ...snapshots };
    delete nextSnapshots[id];
    const normalized = normalizeStoredConfigs(configs.filter((config) => config.id !== id));
    await storageSet({
      [CONFIG_KEY]: normalized,
      [SNAPSHOT_KEY]: nextSnapshots,
      ...await navigationFields(normalized)
    });
    return normalized;
  });
}

export async function exportProviderConfig(providerId) {
  const configs = await getProviderConfigs();
  const config = configs.find((item) => item.id === providerId);
  if (!config) throw new Error(`unknown provider: ${providerId}`);
  return normalizeProviderConfig(config);
}

export async function getSnapshots() {
  const data = await storageGet(SNAPSHOT_KEY);
  return data[SNAPSHOT_KEY] && typeof data[SNAPSHOT_KEY] === "object" ? data[SNAPSHOT_KEY] : {};
}

function retainProviderVisits(visits, configs) {
  const ids = new Set(configs.map((config) => config.id));
  return Object.fromEntries(Object.entries(visits).filter(([id]) => ids.has(id)));
}

export async function getRecentVisits() {
  const data = await storageGet(RECENT_VISITS_KEY);
  return normalizeRecentVisits(data[RECENT_VISITS_KEY]);
}

export async function recordProviderVisit(pageUrl, visitedAt = Date.now()) {
  if (!Number.isSafeInteger(visitedAt) || visitedAt <= 0 || visitedAt > 8.64e15) return;
  return withStorageMutationLock(async () => {
    const configs = await getProviderConfigs();
    const { bookmarks } = await getNavigation(configs);
    const sites = [...configs, ...bookmarks];
    const matched = configsForVisit(sites, pageUrl);
    if (!matched.length) return;
    const visits = retainProviderVisits(await getRecentVisits(), sites);
    let changed = false;
    for (const config of matched) {
      if (!Object.hasOwn(visits, config.id) || visitedAt > visits[config.id]) {
        Object.defineProperty(visits, config.id, { value: visitedAt, enumerable: true, configurable: true, writable: true });
        changed = true;
      }
    }
    if (changed) await storageSet({ [RECENT_VISITS_KEY]: visits });
  });
}

function snapshotTime(snapshot) {
  const value = Date.parse(snapshot?.checkedAt || snapshot?.updatedAt || "");
  return Number.isFinite(value) ? value : null;
}

function shouldReplaceSnapshot(current, next) {
  if (!current) return true;
  const currentTime = snapshotTime(current);
  const nextTime = snapshotTime(next);
  return currentTime == null || nextTime == null || nextTime >= currentTime;
}

export async function saveSnapshot(snapshot) {
  return withStorageMutationLock(async () => {
    const snapshots = await getSnapshots();
    if (!shouldReplaceSnapshot(snapshots[snapshot.id], snapshot)) return snapshots[snapshot.id];
    snapshots[snapshot.id] = snapshot;
    await storageSet({ [SNAPSHOT_KEY]: snapshots });
    return snapshot;
  });
}

export async function saveSnapshots(snapshotList) {
  if (!Array.isArray(snapshotList) || !snapshotList.length) return [];
  return withStorageMutationLock(async () => {
    const snapshots = await getSnapshots();
    for (const snapshot of snapshotList) {
      if (snapshot?.id && shouldReplaceSnapshot(snapshots[snapshot.id], snapshot)) snapshots[snapshot.id] = snapshot;
    }
    await storageSet({ [SNAPSHOT_KEY]: snapshots });
    return snapshotList;
  });
}

/**
 * Save refresh results only for providers that still exist when the storage
 * transaction commits. This prevents an in-flight refresh from recreating a
 * snapshot after its provider has been deleted.
 */
export async function saveCurrentProviderSnapshot(snapshot, source) {
  const [saved] = await saveCurrentProviderSnapshots([snapshot], source && [source]);
  return saved;
}

export async function saveCurrentProviderSnapshots(snapshotList, sources) {
  if (!Array.isArray(snapshotList) || !snapshotList.length) return [];
  return withStorageMutationLock(async () => {
    const [configs, snapshots] = await Promise.all([getProviderConfigs(), getSnapshots()]);
    const { paused, navigationOnly } = await getNavigation(configs);
    if (navigationOnly) return [];
    const current = new Map(configs.filter(config => config.enabled && !paused.includes(config.id)).map(config => [config.id, config]));
    const expected = sources && new Map(sources.map(item => [item.id, item]));
    const saved = [];
    let changed = false;
    for (const snapshot of snapshotList) {
      if (!snapshot?.id || !current.has(snapshot.id)) continue;
      if (expected && !sameCollectionSource(current.get(snapshot.id), expected.get(snapshot.id))) continue;
      if (!shouldReplaceSnapshot(snapshots[snapshot.id], snapshot)) {
        saved.push(snapshots[snapshot.id]);
        continue;
      }
      snapshots[snapshot.id] = snapshot;
      changed = true;
      saved.push(snapshot);
    }
    if (changed) await storageSet({ [SNAPSHOT_KEY]: snapshots });
    return saved;
  });
}

export async function getSecret(name) {
  const data = await storageGet(SECRETS_KEY);
  return data[SECRETS_KEY]?.[name] || "";
}

export async function setSecret(name, value) {
  return withStorageMutationLock(async () => {
    const data = await storageGet(SECRETS_KEY);
    const secrets = data[SECRETS_KEY] && typeof data[SECRETS_KEY] === "object" ? data[SECRETS_KEY] : {};
    secrets[name] = value;
    await storageSet({ [SECRETS_KEY]: secrets });
  });
}

export async function deleteSecret(name) {
  return withStorageMutationLock(async () => {
    const data = await storageGet(SECRETS_KEY);
    const secrets = data[SECRETS_KEY] && typeof data[SECRETS_KEY] === "object" ? { ...data[SECRETS_KEY] } : {};
    delete secrets[name];
    await storageSet({ [SECRETS_KEY]: secrets });
  });
}

export async function getExtensionSettings() {
  const data = await storageGet(SETTINGS_KEY);
  return normalizeExtensionSettings(data[SETTINGS_KEY]);
}

export async function saveExtensionSettings(settings) {
  return withStorageMutationLock(async () => {
    const current = await getExtensionSettings();
    const normalized = normalizeExtensionSettings({ ...current, ...settings });
    await storageSet({ [SETTINGS_KEY]: normalized });
    return normalized;
  });
}

export async function markAutoRefreshCompleted(at = new Date().toISOString()) {
  return saveExtensionSettings({
    lastAutoRefreshAt: at,
    lastAutoRefreshAttemptAt: at,
    lastAutoRefreshError: null
  });
}

export async function markAutoRefreshStarted(at = new Date().toISOString()) {
  return saveExtensionSettings({ lastAutoRefreshAttemptAt: at, lastAutoRefreshError: null });
}

export async function markAutoRefreshFailed(error, at = new Date().toISOString()) {
  return saveExtensionSettings({
    lastAutoRefreshAttemptAt: at,
    lastAutoRefreshError: error?.message || String(error || "Auto refresh failed")
  });
}
