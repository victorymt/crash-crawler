import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_PROVIDER_CONFIGS } from "../extension/src/shared/config.js";
import { configsForVisit, normalizeRecentVisits, recentProviderConfigs } from "../extension/src/shared/recent_visits.js";
import { registerRecentVisitListeners } from "../extension/src/background/recent_visits.js";
import {
  deleteProviderConfig, getRecentVisits, importProviderConfigs,
  recordProviderVisit, saveProviderConfigs
} from "../extension/src/shared/storage.js";

const provider = (id, extra = {}) => ({
  id, name: id, type: "page", enabled: true, refreshOnVisit: false,
  targetUrl: `https://${id}.test/dashboard`, secondaryUrls: [], ...extra
});

function event() {
  const listeners = [];
  return {
    addListener(listener) { listeners.push(listener); },
    async emit(...args) { await Promise.all(listeners.map((listener) => listener(...args))); }
  };
}

function setup(t, configs = [provider("one"), provider("two")]) {
  const original = globalThis.chrome;
  const store = {
    providerConfigs: [...DEFAULT_PROVIDER_CONFIGS.map((item) => ({ ...item, enabled: false })), ...configs]
  };
  const tabs = new Map([[1, { id: 1, windowId: 1, active: true, status: "complete", url: "https://one.test/dashboard" }]]);
  const windows = new Map([[1, { id: 1, focused: true }]]);
  const denied = new Set();
  const storage = {
    async get(key) { return structuredClone({ [key]: store[key] }); },
    async set(value) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      Object.assign(store, structuredClone(value));
    }
  };
  const browser = {
    runtime: { onInstalled: event(), onStartup: event(), onMessage: event() },
    storage: { local: storage, session: storage },
    permissions: { async contains({ origins }) { return !denied.has(origins[0]); } },
    tabs: {
      onActivated: event(), onUpdated: event(),
      async get(id) {
        if (!tabs.has(id)) throw new Error("Tab closed");
        return { ...tabs.get(id) };
      },
      async query({ windowId }) { return [...tabs.values()].filter((tab) => tab.active && tab.windowId === windowId); }
    },
    windows: {
      onFocusChanged: event(),
      async get(id) {
        if (!windows.has(id)) throw new Error("Window closed");
        return { ...windows.get(id) };
      }
    }
  };
  globalThis.chrome = browser;
  t.after(() => { globalThis.chrome = original; });
  return { store, browser, tabs, windows, denied };
}

test("visit matching uses primary/secondary origins independently of refresh and sorts unique providers", () => {
  const configs = [
    provider("one"),
    provider("two", { secondaryUrls: [{ url: "https://one.test/account" }] }),
    provider("off", { targetUrl: "https://one.test", enabled: false })
  ];
  assert.deepEqual(configsForVisit(configs, "https://one.test/other?token=private").map((item) => item.id), ["one", "two"]);
  for (const url of ["http://one.test", "https://one.test.evil.test", "chrome://newtab", "invalid"]) {
    assert.deepEqual(configsForVisit(configs, url), []);
  }
  assert.deepEqual(recentProviderConfigs(configs, { one: 100, two: 200, off: 300, removed: 400 }).map((item) => item.id), ["two", "one"]);
  assert.deepEqual(normalizeRecentVisits({ good: 100, invalid: "100", negative: -1, infinite: Infinity, invalidDate: 9e15 }), { good: 100 });
  assert.deepEqual(normalizeRecentVisits([]), {});
});

test("visit writes merge concurrently, preserve newest times and survive module restart without storing URLs", async (t) => {
  const { store } = setup(t);
  await Promise.all([
    recordProviderVisit("https://one.test/?secret=private", 300),
    recordProviderVisit("https://two.test/path", 200),
    recordProviderVisit("https://one.test/older", 100)
  ]);
  assert.deepEqual(await getRecentVisits(), { one: 300, two: 200 });
  assert.deepEqual(store.providerRecentVisits, { one: 300, two: 200 });
  const restarted = await import(`../extension/src/shared/storage.js?restart=${Date.now()}`);
  assert.deepEqual(await restarted.getRecentVisits(), { one: 300, two: 200 });
});

test("deleted providers cannot be recreated by queued visits; config replacement prunes records", async (t) => {
  const { store } = setup(t);
  await recordProviderVisit("https://one.test", 100);
  await Promise.all([deleteProviderConfig("one"), recordProviderVisit("https://one.test", 200)]);
  assert.deepEqual(await getRecentVisits(), {});
  await recordProviderVisit("https://two.test", 300);
  await importProviderConfigs([provider("three")], { mode: "replace" });
  assert.deepEqual(await getRecentVisits(), {});
  await recordProviderVisit("https://three.test", 400);
  await saveProviderConfigs(store.providerConfigs.filter((item) => item.id !== "three"));
  assert.deepEqual(await getRecentVisits(), {});
});

test("foreground navigation, tab activation and window focus record visits with refresh-on-visit disabled", async (t) => {
  const { browser, tabs, windows } = setup(t);
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  registerRecentVisitListeners(browser);
  await browser.tabs.onUpdated.emit(1, { status: "complete" }, tabs.get(1));
  assert.deepEqual(await getRecentVisits(), { one: 1000 });

  now = 2000;
  tabs.get(1).active = false;
  tabs.set(2, { id: 2, windowId: 1, active: true, status: "complete", url: "https://two.test/account" });
  await browser.tabs.onActivated.emit({ tabId: 2 });
  assert.deepEqual(await getRecentVisits(), { one: 1000, two: 2000 });

  now = 3000;
  tabs.get(1).active = true;
  tabs.get(2).active = false;
  await browser.windows.onFocusChanged.emit(1);
  assert.deepEqual(await getRecentVisits(), { one: 3000, two: 2000 });

  now = 4000;
  windows.get(1).focused = false;
  await browser.windows.onFocusChanged.emit(1);
  await browser.windows.onFocusChanged.emit(-1);
  assert.deepEqual(await getRecentVisits(), { one: 3000, two: 2000 });
});

test("background loads, DOM/title changes, ungranted, private, disabled and missing pages do not record visits", async (t) => {
  const { browser, tabs, denied } = setup(t, [provider("one", { enabled: false }), provider("two")]);
  registerRecentVisitListeners(browser);
  const tab = tabs.get(1);
  await browser.tabs.onActivated.emit({ tabId: 1 });
  tab.url = "https://two.test";
  tab.active = false;
  await browser.tabs.onUpdated.emit(1, { status: "complete" }, tab);
  tab.active = true;
  await browser.tabs.onUpdated.emit(1, { title: "Automatic DOM update" }, tab);
  denied.add("https://two.test/*");
  await browser.tabs.onActivated.emit({ tabId: 1 });
  denied.clear();
  tab.incognito = true;
  await browser.tabs.onActivated.emit({ tabId: 1 });
  tab.incognito = false;
  tab.status = "loading";
  await browser.tabs.onActivated.emit({ tabId: 1 });
  tab.status = "complete";
  delete tab.url;
  await browser.tabs.onActivated.emit({ tabId: 1 });
  tabs.delete(1);
  await browser.tabs.onActivated.emit({ tabId: 1 });
  assert.deepEqual(await getRecentVisits(), {});
});

test("navigation is rechecked after a slow permission lookup", async (t) => {
  const { browser, tabs } = setup(t);
  registerRecentVisitListeners(browser);
  browser.permissions.contains = async () => {
    tabs.get(1).url = "https://two.test/changed";
    return true;
  };
  await browser.tabs.onActivated.emit({ tabId: 1 });
  assert.deepEqual(await getRecentVisits(), {});
});

test("service worker exposes visits through providers:list and registers listeners after restart", async (t) => {
  const { browser } = setup(t);
  await import(`../extension/src/background/service_worker.js?recent=${Date.now()}`);
  await browser.tabs.onActivated.emit({ tabId: 1 });
  const response = await new Promise((resolve) => {
    browser.runtime.onMessage.emit({ type: "providers:list" }, {}, resolve);
  });
  assert.equal(response.ok, true);
  assert.ok(response.recentVisits.one > 0);
  assert.equal(response.recentVisits.two, undefined);
});
