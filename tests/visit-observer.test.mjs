import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("visit observer registers only enabled opted-in origins", async () => {
  const originalChrome = globalThis.chrome;
  let registration = null;
  let unregistered = null;
  globalThis.chrome = {
    permissions: {
      async contains({ origins }) { return origins[0] !== "https://denied.test/*"; }
    },
    scripting: {
      async unregisterContentScripts(options) { unregistered = options; },
      async registerContentScripts(entries) { registration = entries[0]; }
    }
  };

  try {
    const {
      configsForObservedUrl,
      syncVisitObserver,
      VISIT_CONTENT_SCRIPT_ID
    } = await import(`../extension/src/background/visit_observer.js?observer=${Date.now()}`);
    const configs = [
      { id: "yes", enabled: true, refreshOnVisit: true, targetUrl: "https://yes.test/dashboard", secondaryUrls: [] },
      { id: "no", enabled: true, refreshOnVisit: false, targetUrl: "https://no.test/dashboard", secondaryUrls: [] },
      { id: "disabled", enabled: false, refreshOnVisit: true, targetUrl: "https://disabled.test", secondaryUrls: [] },
      { id: "denied", enabled: true, refreshOnVisit: true, targetUrl: "https://denied.test", secondaryUrls: [] }
    ];

    const result = await syncVisitObserver(configs);
    assert.deepEqual(unregistered, { ids: [VISIT_CONTENT_SCRIPT_ID] });
    assert.equal(result.registered, true);
    assert.deepEqual(registration.matches, ["https://yes.test/*"]);
    assert.deepEqual(configsForObservedUrl(configs, "https://yes.test/account").map((item) => item.id), ["yes"]);
    assert.deepEqual(configsForObservedUrl(configs, "https://no.test/dashboard"), []);

    const content = await readFile(new URL("../extension/src/content/provider_observer.js", import.meta.url), "utf8");
    assert.match(content, /provider:pageObserved/);
    assert.doesNotMatch(content, /localStorage|sessionStorage|executeScript/);
  } finally {
    globalThis.chrome = originalChrome;
  }
});

test("content observer reports the final change after a login redirect without polling an idle page", async t => {
  const { runInNewContext } = await import("node:vm");
  const source = await readFile(new URL("../extension/src/content/provider_observer.js", import.meta.url), "utf8");
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const messages = [];
  const events = {};
  const addEventListener = (key, handler) => { events[key] = handler; };
  const location = { href: "https://relay.test/login" };
  const document = { documentElement: {}, addEventListener };
  runInNewContext(source, {
    Date, setTimeout, clearTimeout, document, location, addEventListener, navigation: { addEventListener },
    MutationObserver: class { constructor(handler) { events.mutate = handler; } observe() {} },
    chrome: { runtime: { sendMessage(message) { messages.push(message.url); } } }
  });
  const tick = ms => t.mock.timers.tick(ms);
  tick(1000);
  assert.deepEqual(messages, [location.href]);
  tick(5000);
  location.href = "https://relay.test/dashboard";
  events.popstate();
  for (let i = 0; i < 20; i++) { events.mutate(); tick(500); }
  assert.deepEqual(messages, ["https://relay.test/login", location.href]);
  tick(1000);
  tick(30_000);
  assert.equal(messages.length, 2);
  document.hidden = true;
  events.mutate();
  tick(30_000);
  assert.equal(messages.length, 2);
  document.hidden = false;
  events.visibilitychange();
  tick(1000);
  assert.equal(messages.length, 3);
  // SPA navigation can happen during a burst of mutations with no popstate.
  events.mutate();
  for (let i = 0; i < 32; i++) { tick(500); events.mutate(); }
  assert.equal(messages.length, 4);
  location.href = "https://relay.test/account";
  events.navigatesuccess();
  for (let i = 0; i < 30; i++) { tick(500); events.mutate(); }
  assert.equal(messages.length, 5);
  assert.equal(messages.at(-1), location.href);
});

test("worker merges visits across documents while a check is running and during cooldown", async t => {
  const { createVisitScheduler } = await import("../extension/src/background/visit_observer.js");
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const calls = [];
  let finish;
  const first = new Promise(resolve => { finish = resolve; });
  const schedule = createVisitScheduler(async (id, origin) => {
    calls.push([id, origin]);
    if (calls.length === 1) await first;
    return calls.length;
  });
  const start = schedule("a", "https://relay.test/login");
  await Promise.resolve();
  const next = schedule("a", "https://relay.test/dashboard");
  assert.equal(next, schedule("a", "https://relay.test/account"));
  finish();
  await start;
  t.mock.timers.tick(5000);
  assert.equal(next, schedule("a", "https://relay.test/account"));
  assert.equal(await schedule("b", "https://second.test/"), 2);
  assert.equal(calls.length, 2);
  t.mock.timers.tick(10_000);
  assert.equal(await next, 3);
  assert.deepEqual(calls.at(-1), ["a", "https://relay.test"]);
});
