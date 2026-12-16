import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_PROVIDER_CONFIGS } from "../extension/src/shared/config.js";
import {
  getMonitoredConfigs, getNavigation, getProviderConfigs, getRecentVisits,
  recordProviderVisit, saveCurrentProviderSnapshot, saveProviderConfig, saveProviderConfigs, updateNavigation
} from "../extension/src/shared/storage.js";
import { matchingTab, navigationSites, siteUrl, visitPeriod } from "../extension/src/shared/navigation.js";
import { openSite } from "../extension/src/background/navigation.js";
import { popupNavigation } from "../extension/src/popup/navigation.js";

test("popup can render an older providers:list response without navigation or sites", () => {
  const configs = DEFAULT_PROVIDER_CONFIGS.filter(item => item.enabled);
  const state = popupNavigation({ configs, providers: [], recentVisits: {} });
  assert.equal(state.legacy, true);
  assert.equal(state.navigationOnly, false);
  assert.deepEqual(state.sites, configs);
  assert.deepEqual(state.pinned, []);
  assert.deepEqual(state.paused, []);
  assert.deepEqual(state.visitOnly, []);
});

test("popup retains paused sites and bookmarks when the background omits visitOnly", () => {
  const site = DEFAULT_PROVIDER_CONFIGS[0];
  const link = { id: "link:abc", type: "bookmark", name: "Relay", targetUrl: "https://relay.test" };
  const state = popupNavigation({
    configs: [], sites: [site, link],
    navigation: { navigationOnly: true, paused: [site.id], bookmarks: [link], pinned: [link.id, site.id] }
  });
  assert.equal(state.legacy, false);
  assert.equal(state.navigationOnly, true);
  assert.deepEqual(state.paused, [site.id]);
  assert.deepEqual(state.pinned, [link.id, site.id]);
  assert.deepEqual(state.visitOnly, []);
  assert.deepEqual(state.sites, [site, link]);
});

function setup(t) {
  const original = globalThis.chrome;
  const store = {
    providerConfigs: DEFAULT_PROVIDER_CONFIGS.map(item => ({ ...item, enabled: item.id === "deepseek" })),
    providerSnapshots: { deepseek: { id: "deepseek", status: "needs_login" } }
  };
  const local = {
    async get(key) { return structuredClone({ [key]: store[key] }); },
    async set(value) { Object.assign(store, structuredClone(value)); }
  };
  const events = { addListener() {} };
  const actions = [];
  const tabs = [];
  let handle;
  const browser = {
    storage: { local, session: local },
    windows: {
      async getCurrent() { return { id: 1 }; },
      async update(id, input) { actions.push(["focus", id, input.focused]); }
    },
    tabs: {
      async query() { return tabs; },
      async get(id) { return tabs.find(tab => tab.id === id); },
      async create({ url, active }) { actions.push(["create", url, active]); return {}; },
      async update(id, { active }) { actions.push(["active", id, active]); }
    },
    runtime: { onInstalled: events, onStartup: events, onMessage: { addListener(listener) { handle = listener; } } },
    alarms: {
      async clear() { actions.push("clear"); },
      async create() { actions.push("alarm"); }
    },
    action: { async setBadgeText({ text }) { actions.push(["badge", text]); } }
  };
  globalThis.chrome = browser;
  t.after(() => { globalThis.chrome = original; });
  const send = (type, input = {}) => new Promise(resolve => handle({ type, ...input }, {}, resolve));
  return { browser, tabs, actions, store, send };
}

const add = { action: "save", name: "My relay", targetUrl: "https://relay.test/dashboard", pinned: true };

test("bookmarks work without login, parsing or host permissions and survive provider replacement", async t => {
  const { store } = setup(t);
  const id = await updateNavigation({ ...add, visited: true });
  assert.ok((await getRecentVisits())[id] > 0);
  assert.equal((await getProviderConfigs()).some(site => site.id === id), false);
  await saveProviderConfigs([]);
  const configs = await getProviderConfigs();
  const navigation = await getNavigation(configs);
  assert.deepEqual(navigation.pinned, [id]);
  assert.equal(navigationSites(configs, navigation).find(site => site.id === id).targetUrl, add.targetUrl);
  assert.ok(store.providerRecentVisits[id]);
  await assert.rejects(updateNavigation({ ...add, targetUrl: "https://relay.test/other" }), /已存在/);
  await assert.rejects(updateNavigation({ ...add, targetUrl: "https://platform.deepseek.com" }), /已存在/);
  await updateNavigation({ ...add, id, name: "Renamed" });
  assert.equal(store.siteNavigation.bookmarks[0].name, "Renamed");
  await updateNavigation({ action: "forget", id });
  assert.deepEqual(await getRecentVisits(), {});
  await recordProviderVisit("https://relay.test/usage", 100);
  assert.deepEqual(await getRecentVisits(), { [id]: 100 });
  await updateNavigation({ action: "remove", id });
  assert.deepEqual(store.siteNavigation.bookmarks, []);
  assert.deepEqual(store.siteNavigation.pinned, []);
  assert.deepEqual(await getRecentVisits(), {});
});

test("invalid URLs cannot become bookmarks", () => {
  for (const input of ["", "chrome://extensions", "file:///etc", "javascript:void(0)", "https://user:pw@relay.test"]) {
    assert.throws(() => siteUrl(input));
  }
  assert.equal(siteUrl("http://localhost:8080/").origin, "http://localhost:8080");
});

test("pins, aliases and recent visits survive independent updates without changing Provider configs", async t => {
  const { store } = setup(t);
  const original = structuredClone(store.providerConfigs);
  const id = await updateNavigation(add);
  await Promise.all([
    updateNavigation({ action: "save", id: "deepseek", name: "主力", paused: true, pinned: true }),
    recordProviderVisit("https://relay.test/usage", 123),
    updateNavigation({ action: "move", id: "deepseek", to: id })
  ]);
  assert.deepEqual(store.providerConfigs, original);
  assert.deepEqual(store.siteNavigation.pinned, ["deepseek", id]);
  assert.equal(store.siteNavigation.aliases.deepseek, "主力");
  assert.equal(store.providerRecentVisits[id], 123);
  assert.deepEqual(await getMonitoredConfigs(), []);
  await recordProviderVisit("https://platform.deepseek.com/usage", 456);
  assert.equal(store.providerRecentVisits.deepseek, 456);
  assert.equal(await saveCurrentProviderSnapshot({ id: "deepseek", status: "ok" }), undefined);
  assert.equal(store.providerSnapshots.deepseek.status, "needs_login");
  await updateNavigation({ action: "pin", id, pinned: false });
  assert.deepEqual(store.siteNavigation.pinned, ["deepseek"]);
});

test("normal activation switches windows, background clicks open a new tab without recording a visit", async t => {
  const { browser, actions, tabs } = setup(t);
  const id = await updateNavigation(add);
  tabs.push({ id: 7, windowId: 2, url: "https://relay.test/account" });
  await openSite(id, true, browser);
  assert.deepEqual(await getRecentVisits(), {});
  await openSite(id, false, browser);
  assert.deepEqual(actions, [["create", add.targetUrl, false], ["active", 7, true], ["focus", 2, true]]);
  assert.ok((await getRecentVisits())[id]);
  browser.tabs.get = async () => { throw new Error("closed"); };
  await openSite(id, false, browser);
  assert.deepEqual(actions.at(-1), ["create", add.targetUrl, true]);
});

test("tab selection prefers the current window and never reuses unrelated, private or navigating-away tabs", () => {
  const tab = { id: 2, windowId: 2, url: add.targetUrl };
  const local = { id: 3, windowId: 1, url: "https://relay.test/other" };
  assert.equal(matchingTab(add, [tab, local], 1), local);
  assert.equal(matchingTab(add, [
    { ...tab, incognito: true }, { ...tab, url: "https://relay.test.example" },
    { ...tab, url: "http://relay.test" }, { ...tab, pendingUrl: "https://other.test" }, { id: 23 }
  ], 1), null);
});

test("recent sections use local calendar boundaries", () => {
  const now = new Date(2026, 0, 2, 0, 1);
  assert.equal(visitPeriod(now.getTime(), now), "今天");
  assert.equal(visitPeriod(new Date(2026, 0, 1, 23, 59).getTime(), now), "昨天");
  assert.equal(visitPeriod(new Date(2025, 11, 27).getTime(), now), "近七天");
  assert.equal(visitPeriod(new Date(2025, 11, 26).getTime(), now), "更早");
});

test("global navigation mode stops monitoring, clears badge and preserves individual preferences", async t => {
  const { send, actions, store } = setup(t);
  await import(`../extension/src/background/service_worker.js?navigation=${Date.now()}`);
  const update = change => send("navigation:change", { change });
  assert.equal((await update({ action: "mode", enabled: true })).ok, true);
  const result = await send("providers:list");
  assert.deepEqual(result.sites.map(item => item.id), ["deepseek"]);
  assert.deepEqual(result.providers, []);
  assert.deepEqual(actions, ["clear", ["badge", ""]]);
  assert.equal((await send("providers:refresh", { providerId: "deepseek" })).ok, false);
  assert.deepEqual((await send("providers:refreshAll")).providers, []);
  assert.deepEqual((await send("providers:refreshChannels")).providers, []);
  assert.equal((await send("providers:refreshFailed")).started, false);
  assert.equal(store.providerSnapshots.deepseek.status, "needs_login");
  await update({ action: "save", id: "deepseek", paused: true });
  await update({ action: "mode", enabled: false });
  assert.deepEqual((await send("providers:list")).providers, []);
  assert.ok(actions.includes("alarm"));
  await update({ action: "save", id: "deepseek", paused: false });
  assert.equal((await send("providers:list")).providers[0].status, "needs_login");
  assert.deepEqual(actions.at(-1), ["badge", "1"]);
});

test("upgrading a bookmark to a provider preserves its navigation identity", async t => {
  const { store } = setup(t);
  const id = await updateNavigation(add);
  await recordProviderVisit(add.targetUrl, 100);
  await saveProviderConfig({ id: "relay", name: "Detected", type: "page", targetUrl: add.targetUrl }, { adoptBookmark: true });
  assert.equal(store.siteNavigation.bookmarks.length, 0);
  assert.deepEqual(store.siteNavigation.pinned, ["relay"]);
  assert.equal(store.siteNavigation.aliases.relay, add.name);
  assert.equal(store.providerRecentVisits[id], undefined);
  assert.equal(store.providerRecentVisits.relay, 100);
});

test("visit-only overrides the visit opt-in locally, skips alarms and respects global pause", async t => {
  const { store } = setup(t);
  const source = store.providerConfigs.find(item => item.id === "deepseek");
  source.refreshOnVisit = false;
  const initial = structuredClone(store.providerConfigs);
  const save = changes => updateNavigation({ action: "save", id: source.id, ...changes });
  assert.deepEqual((await getNavigation(await getProviderConfigs())).visitOnly, []);
  await save({ visitOnly: true });
  assert.equal((await getMonitoredConfigs("manual"))[0].id, source.id);
  assert.equal((await getMonitoredConfigs("page-visit"))[0].refreshOnVisit, true);
  assert.deepEqual(await getMonitoredConfigs("auto"), []);
  await updateNavigation({ action: "mode", enabled: true });
  assert.deepEqual(await getMonitoredConfigs("page-visit"), []);
  await updateNavigation({ action: "mode", enabled: false });
  assert.deepEqual(store.siteNavigation.visitOnly, [source.id]);
  await save({ paused: true, visitOnly: true });
  assert.deepEqual(store.siteNavigation.visitOnly, []);
  assert.deepEqual(await getMonitoredConfigs("page-visit"), []);
  await save({ paused: false, visitOnly: false });
  assert.equal((await getMonitoredConfigs("page-visit"))[0].refreshOnVisit, false);
  assert.equal((await getMonitoredConfigs("auto"))[0].id, source.id);
  assert.deepEqual(store.providerConfigs, initial);
});

test("retry skips providers that recovered after the previous batch", async t => {
  const { send, store } = setup(t);
  store.providerRefreshRun = { state: "complete", providers: { deepseek: { state: "complete", snapshotStatus: "needs_login" } } };
  store.providerSnapshots.deepseek.status = "ok";
  await import(`../extension/src/background/service_worker.js?retry=${Date.now()}`);
  assert.equal((await send("providers:refreshFailed")).started, false);
  assert.equal(store.providerSnapshots.deepseek.status, "ok");
});

test("bulk open respects login status, duplicate origins, pending URLs and private windows", async t => {
  const { store, send, tabs, actions } = setup(t);
  const addSite = (id, host, status) => {
    store.providerConfigs.push({ id, name: id, type: "page", targetUrl: `https://${host}.test/${id}` });
    store.providerSnapshots[id] = { id, status };
  };
  addSite("first", "one", "needs_login");
  addSite("second", "one", "needs_login");
  addSite("third", "three", "ok");
  addSite("fourth", "four", "ok");
  tabs.push({ id: 1, url: "https://platform.deepseek.com/login" },
    { id: 2, url: "https://one.test/", pendingUrl: "https://three.test/home" },
    { id: 3, incognito: true, url: "https://four.test/home" });
  await import("../extension/src/background/service_worker.js?bulk-open");
  assert.deepEqual(await send("navigation:openProviders", { loginOnly: true }), { ok: true, opened: 1, skipped: 2, failed: 0 });
  assert.deepEqual(actions, [["create", "https://one.test/first", false]]);
  tabs.push({ id: 4, url: "https://one.test/first" });
  assert.deepEqual(await send("navigation:openProviders"), { ok: true, opened: 1, skipped: 4, failed: 0 });
  assert.deepEqual(actions.at(-1), ["create", "https://four.test/fourth", false]);
});
