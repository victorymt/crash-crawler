import assert from "node:assert/strict";
import test from "node:test";
import { autoRefreshPlan, errorSnapshot } from "../extension/src/shared/snapshots.js";

const relay = { id: "relay", type: "page", name: "Relay", targetUrl: "https://relay.test/dashboard" };

test("login pauses survive a failed visit and older snapshots but do not follow a changed site", () => {
  const previous = { status: "needs_login", balances: [{ value: "12" }] };
  const failed = errorSnapshot(relay, previous, { code: "TIMEOUT" }, { trigger: "page-visit" });
  for (const snapshot of [previous, failed]) {
    assert.equal(autoRefreshPlan(relay, snapshot, 30).waitingForLogin, true);
    assert.deepEqual(snapshot.balances, previous.balances);
  }
  assert.equal(failed.errorCode, "TIMEOUT");
  assert.deepEqual(autoRefreshPlan({ ...relay, targetUrl: "https://other.test/" }, failed, 30), {});
  assert.deepEqual(autoRefreshPlan(relay, { ...failed, status: "ok" }, 30), {});
});

test("only automatic failures increase the delay, capped at a day and scaled to the current interval", () => {
  let snapshot;
  const minute = 60_000;
  for (const [index, delay] of [2, 4, 8, 16, 32, 48, 48].entries()) {
    const start = index * 24 * 60 * minute;
    snapshot = errorSnapshot(relay, snapshot, { code: "NETWORK_ERROR" }, { trigger: "auto", autoStartedAt: start });
    const plan = autoRefreshPlan(relay, snapshot, 30);
    assert.deepEqual(plan, { retryAt: start + delay * 30 * minute });
    if (!index) assert.deepEqual(autoRefreshPlan(relay, snapshot, 15), { retryAt: start + 30 * minute });
    for (const trigger of ["manual", "page-visit"]) {
      snapshot = errorSnapshot(relay, snapshot, { code: "ACCESS_DENIED" }, { trigger });
      assert.deepEqual(autoRefreshPlan(relay, snapshot, 30), plan);
    }
  }
});

test("automatic selector collection requires a visit instead of creating a hidden tab", async () => {
  const originalChrome = globalThis.chrome;
  let createdTabs = 0;

  globalThis.chrome = {
    permissions: { async contains() { return true; } },
    tabs: {
      async query() { return []; },
      async create() {
        createdTabs += 1;
        throw new Error("automatic refresh must not create a tab");
      }
    },
    scripting: { async executeScript() { return []; } }
  };

  try {
    const { collectProvider } = await import(`../extension/src/providers/index.js?auto-policy=${Date.now()}`);
    await assert.rejects(
      () => collectProvider({
        id: "visit-required",
        name: "Visit Required",
        type: "page",
        targetUrl: "https://example.test/dashboard",
        enabled: true,
        secondaryUrls: [],
        parserRules: {
          balances: [{ id: "balance", label: "余额", selector: ".balance" }],
          quotas: [],
          textMetrics: []
        }
      }, {
        trigger: "auto",
        tabPolicy: "reuse-open-tabs"
      }),
      (error) => {
        assert.equal(error.code, "NEEDS_VISIT");
        assert.equal(error.collection.attempts.at(-1).errorCode, "NEEDS_VISIT");
        return true;
      }
    );
    assert.equal(createdTabs, 0);
  } finally {
    globalThis.chrome = originalChrome;
  }
});
