import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_PROVIDER_CONFIGS } from "../extension/src/shared/config.js";

function storageArea(store) {
  return {
    async get(key) {
      if (Array.isArray(key)) return Object.fromEntries(key.map((item) => [item, store[item]]));
      if (typeof key === "object" && key) {
        return Object.fromEntries(Object.keys(key).map((item) => [item, store[item]]));
      }
      return { [key]: store[key] };
    },
    async set(value) { Object.assign(store, value); }
  };
}

async function waitFor(check, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for service worker recovery");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("alarms skip login and cooling sites across worker restarts, visits and manual retries restore them", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-01-01T00:00:00Z") });
  const period = 30 * 60_000;
  const site = id => ({
    id, name: id, type: "page", enabled: true, refreshOnVisit: id !== "manual",
    targetUrl: `https://${id}.test/dashboard`,
    parserRules: { loginHints: ["请先登录"], balances: [{ label: "余额", pattern: "余额：(\\d+)", valueGroup: 1 }] }
  });
  const store = {
    providerConfigs: [
      ...DEFAULT_PROVIDER_CONFIGS.map(config => ({ ...config, enabled: false })),
      ...["login", "manual", "offline", "healthy"].map(site)
    ],
    providerSnapshots: { login: { id: "login", status: "ok", balances: [{ value: "12" }] } }
  };
  const original = globalThis.chrome;
  t.after(() => { globalThis.chrome = original; });
  let alarm, onMessage;
  globalThis.chrome = {
    runtime: {
      onInstalled: { addListener() {} },
      onMessage: { addListener(fn) { onMessage = fn; } }
    },
    alarms: { onAlarm: { addListener(fn) { alarm = fn; } } },
    storage: { local: storageArea(store), session: storageArea(store) }
  };
  const calls = [];
  const loggedOut = new Set(["login", "manual"]);
  let offline = true;
  t.mock.method(globalThis, "fetch", async url => {
    const id = new URL(url).hostname.split(".")[0];
    calls.push(id);
    if (id === "offline" && offline) throw new Error("Failed to fetch");
    return new Response(loggedOut.has(id) ? "请先登录" : "余额：18");
  });
  const send = (type, id) => new Promise(resolve => onMessage(
    { type, providerId: id }, { tab: { url: site(id).targetUrl } }, resolve
  ));
  const tick = async () => {
    t.mock.timers.tick(period);
    calls.length = 0;
    await alarm({ name: "providers:autoRefresh", scheduledTime: Date.now() });
    return calls.slice().sort();
  };
  await import("../extension/src/background/service_worker.js?retry-start");
  assert.deepEqual(await tick(), ["healthy", "login", "manual", "offline"]);
  const paused = store.providerSnapshots.login;
  assert.equal(paused.status, "needs_login");
  assert.equal(paused.balances[0].value, "12");
  assert.equal(store.providerSnapshots.offline.errorCode, "NETWORK_ERROR");

  await import("../extension/src/background/service_worker.js?retry-resume");
  assert.deepEqual(await tick(), ["healthy"]);
  assert.deepEqual(store.providerSnapshots.login, paused);
  assert.deepEqual(Object.keys(store.providerRefreshRun.providers), ["healthy"]);
  loggedOut.clear();
  assert.deepEqual((await send("provider:pageObserved", "manual")).providers, []);
  const visit = await send("provider:pageObserved", "login");
  assert.equal(visit.providers[0].status, "ok");
  assert.equal(visit.providers[0].balances[0].value, "18.00");
  assert.equal(store.providerSnapshots.login.autoRetry, undefined);
  assert.deepEqual(await tick(), ["healthy", "login", "offline"]);
  assert.equal((await send("providers:refresh", "manual")).provider.status, "ok");
  assert.deepEqual(await tick(), ["healthy", "login", "manual"]);
  assert.equal(store.providerSnapshots.offline.autoRetry.failures, 2);
  offline = false;
  const retry = await send("providers:refreshFailed", "offline");
  assert.deepEqual(retry.providers.map(item => item.id), ["offline"]);
  assert.equal(store.providerSnapshots.offline.autoRetry, undefined);
  assert.deepEqual(await tick(), ["healthy", "login", "manual", "offline"]);
  store.extensionSettings.autoRefreshMinutes = 0;
  assert.deepEqual(await tick(), []);
});

test("service worker resumes an interrupted auto refresh and records completion", async () => {
  const originalChrome = globalThis.chrome;
  const originalFetch = globalThis.fetch;
  const now = new Date().toISOString();
  const store = {
    providerConfigs: DEFAULT_PROVIDER_CONFIGS.map((config) => ({
      ...config,
      enabled: config.id === "deepseek"
    })),
    secrets: { deepseekApiKey: "sk-test" },
    extensionSettings: {
      autoRefreshMinutes: 30,
      autoRefreshTabPolicy: "api-only",
      lastAutoRefreshAt: null,
      lastAutoRefreshAttemptAt: now,
      lastAutoRefreshError: "previous interruption"
    },
    providerRefreshRun: {
      runId: "recover-auto",
      state: "running",
      trigger: "auto",
      tabPolicy: "api-only",
      startedAt: now,
      updatedAt: now,
      providers: {
        deepseek: { state: "running", createdTabId: null, currentStep: "deepseek-api" }
      }
    }
  };

  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    async json() {
      return {
        is_available: true,
        balance_infos: [{ currency: "CNY", total_balance: "8.00", granted_balance: "0", topped_up_balance: "8.00" }]
      };
    }
  });
  globalThis.chrome = {
    runtime: {
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      onMessage: { addListener() {} }
    },
    action: {
      async setBadgeText() {},
      async setBadgeBackgroundColor() {},
      async setTitle() {}
    },
    alarms: {
      async clear() { return true; },
      async create() {},
      onAlarm: { addListener() {} }
    },
    storage: {
      local: storageArea(store),
      session: storageArea(store)
    }
  };

  try {
    await import(`../extension/src/background/service_worker.js?autoRecovery=${Date.now()}`);
    await waitFor(() => store.providerRefreshRun?.state === "complete" && Boolean(store.extensionSettings?.lastAutoRefreshAt));

    assert.equal(store.providerRefreshRun.runId, "recover-auto");
    assert.equal(store.providerRefreshRun.providers.deepseek.state, "complete");
    assert.equal(store.providerSnapshots.deepseek.status, "ok");
    assert.equal(store.extensionSettings.lastAutoRefreshError, null);
  } finally {
    globalThis.chrome = originalChrome;
    globalThis.fetch = originalFetch;
  }
});

function pageWorker(t, run) {
  const providers = ["first", "second", "third"].map(id => ({
    id, name: id, type: "page", enabled: true, targetUrl: `https://${id}.test/dashboard`,
    parserRules: { balances: [{ label: "余额", pattern: "余额：(\\d+)", valueGroup: 1 }] }
  }));
  const store = {
    providerConfigs: [...DEFAULT_PROVIDER_CONFIGS.map(item => ({ ...item, enabled: false })), ...providers],
    providerRefreshRun: run,
    providerSnapshots: { third: { id: "third", status: "ok", balances: [{ value: "12" }] } }
  };
  const original = globalThis.chrome;
  t.after(() => { globalThis.chrome = original; });
  let handler;
  globalThis.chrome = {
    runtime: { onInstalled: { addListener() {} }, onMessage: { addListener(fn) { handler = fn; } } },
    storage: { local: storageArea(store), session: storageArea(store) }
  };
  const send = (type, fields = {}) => new Promise(resolve => handler({ type, ...fields }, {}, resolve));
  return { store, send, providers };
}

test("cancelling a real worker batch leaves the queued site's previous balance intact", async t => {
  const { store, send } = pageWorker(t);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const calls = [];
  t.mock.method(globalThis, "fetch", async url => {
    calls.push(new URL(url).hostname);
    await gate;
    return new Response("余额：18");
  });
  await import("../extension/src/background/service_worker.js?cancel-queue");
  const pending = send("providers:refreshAll");
  await waitFor(() => calls.length === 2);
  assert.equal((await send("providers:cancelRefresh")).cancelled, true);
  release();
  const result = await pending;
  assert.equal(result.cancelled, true);
  assert.deepEqual(result.providers.map(item => item.id), ["first", "second"]);
  assert.equal(store.providerRefreshRun.providers.third.state, "cancelled");
  assert.equal(store.providerSnapshots.third.status, "ok");
  assert.equal(store.providerSnapshots.third.balances[0].value, "12");
});

test("restarting a manual retry restricts the run to its original pending sites", async t => {
  const { store } = pageWorker(t, {
    state: "running", runId: "retry", trigger: "manual-retry", tabPolicy: "allow-hidden-tabs",
    startedAt: new Date().toISOString(), providers: { second: { state: "running" }, third: { state: "complete" } }
  });
  const calls = [];
  t.mock.method(globalThis, "fetch", async url => {
    calls.push(new URL(url).hostname);
    return new Response("余额：18");
  });
  await import("../extension/src/background/service_worker.js?resume-retry");
  await waitFor(() => store.providerRefreshRun.state === "complete");
  assert.deepEqual(calls, ["second.test"]);
  assert.equal(store.providerRefreshRun.runId, "retry");
});

test("changing a URL clears the old balance and rejects late results for the old site", async t => {
  const { send, providers, store } = pageWorker(t);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    await gate;
    return new Response("余额：18");
  });
  await import("../extension/src/background/service_worker.js?change-url");
  const pending = send("providers:refresh", { providerId: "third" });
  await waitFor(() => fetch.mock.callCount() > 0);
  const saved = await send("config:saveProvider", { provider: { ...providers[2], targetUrl: "https://new.test" } });
  release();
  assert.equal(saved.ok, true);
  assert.equal((await pending).ok, false);
  assert.equal(store.providerSnapshots.third, undefined);
  assert.equal((await send("providers:list")).providers.find(item => item.id === "third").status, "idle");
});

test("replace removes missing and changed sources but preserves renamed sites", async t => {
  const { send, providers, store } = pageWorker(t);
  store.providerSnapshots.first = { id: "first", status: "ok" };
  store.providerSnapshots.second = { id: "second", status: "ok" };
  await import("../extension/src/background/service_worker.js?replace-snapshots");
  const result = await send("config:importProviders", {
    mode: "replace",
    providers: [{ ...providers[1], targetUrl: "https://changed.test" }, { ...providers[2], name: "Renamed" }]
  });
  assert.equal(result.ok, true);
  assert.deepEqual(Object.keys(store.providerSnapshots), ["third"]);
  assert.equal(store.providerSnapshots.third.balances[0].value, "12");
});

test("legacy snapshots use the configured link instead of a redirect URL to identify their site", async t => {
  const { send, providers, store } = pageWorker(t);
  store.providerSnapshots.first = { id: "first", type: "page", status: "ok", url: "https://old.test", links: [{ url: "https://old.test" }] };
  store.providerSnapshots.second = { id: "second", type: "page", status: "ok", url: "https://second.test/redirect", links: [{ url: providers[1].targetUrl }] };
  store.providerSnapshots.third.type = "sub2api";
  await import("../extension/src/background/service_worker.js?legacy-links");
  assert.deepEqual((await send("providers:list")).providers.map(item => item.status), ["idle", "ok", "idle"]);
});
