import assert from "node:assert/strict";
import test from "node:test";

test("collection diagnostics redact secrets and classify common failures", async () => {
  const {
    COLLECTION_ERROR_CODES,
    classifyCollectionError,
    createCollectionContext,
    sanitizeDiagnosticMessage
  } = await import(`../extension/src/providers/runtime.js?diagnostics=${Date.now()}`);

  const message = sanitizeDiagnosticMessage(
    "Authorization: Bearer eyJabc.def.ghi api_key=sk-secret123456 refresh_token=refresh-value"
  );
  assert.equal(message.includes("eyJabc.def.ghi"), false);
  assert.equal(message.includes("sk-secret123456"), false);
  assert.equal(message.includes("refresh-value"), false);
  assert.equal(classifyCollectionError(new Error("Timed out after 10ms")), COLLECTION_ERROR_CODES.TIMEOUT);
  assert.equal(classifyCollectionError(new Error("Open extension settings and grant access")), COLLECTION_ERROR_CODES.PERMISSION_REQUIRED);
  assert.equal(classifyCollectionError(new Error("Frame with ID 0 was removed.")), COLLECTION_ERROR_CODES.TAB_CLOSED);

  const context = createCollectionContext({ trigger: "test" });
  await assert.rejects(
    () => context.runAttempt("secret-api", "network", async () => {
      throw new Error("Authorization=Bearer secret-token Cookie=session-secret");
    }),
    /secret-token/
  );
  assert.equal(context.attempts[0].message.includes("secret-token"), false);
  assert.equal(context.attempts[0].message.includes("session-secret"), false);
});

test("login diagnostics distinguish browser permission, network and provider errors", async () => {
  const { classifyCollectionError } = await import("../extension/src/providers/runtime.js");
  const { NotLoggedInError, ParserNeedsFixtureError } = await import("../extension/src/shared/parsers.js");
  for (const [message, expected] of [
    ["没有权限，无法判断登录状态", "PERMISSION_REQUIRED"],
    ["登录状态检查超时 timeout", "TIMEOUT"],
    ["登录检查 Failed to fetch", "NETWORK_ERROR"],
    ["HTTP 403: please sign in", "ACCESS_DENIED"],
    ["HTTP 401", "NOT_LOGGED_IN"],
    ["网页包含上次登录时间", "UNKNOWN"],
    ["sign in history", "UNKNOWN"],
    ["请先登录", "NOT_LOGGED_IN"],
    ["登录状态已过期", "NOT_LOGGED_IN"],
    ["not logged in", "NOT_LOGGED_IN"]
  ]) assert.equal(classifyCollectionError(new Error(message)), expected, message);
  assert.equal(classifyCollectionError(new NotLoggedInError("timeout")), "NOT_LOGGED_IN");
  assert.equal(classifyCollectionError(new ParserNeedsFixtureError("请登录")), "SCHEMA_MISMATCH");
  assert.equal(classifyCollectionError({ code: "NEEDS_VISIT", message: "请先登录" }), "NEEDS_VISIT");
});

test("403 survives a failed page parser, but a successful fallback still wins", async t => {
  const { collectProvider } = await import("../extension/src/providers/index.js");
  const original = globalThis.chrome;
  globalThis.chrome = {};
  t.after(() => { globalThis.chrome = original; });
  let text = "No data";
  t.mock.method(globalThis, "fetch", async url => String(url).includes("/api/")
    ? new Response("Forbidden", { status: 403 }) : new Response(text));
  const config = { id: "denied", type: "newapi", name: "Test", targetUrl: "https://relay.test/dashboard" };
  await assert.rejects(collectProvider(config), error => {
    assert.equal(error.code, "ACCESS_DENIED");
    assert.deepEqual(error.collection.attempts.map(a => a.errorCode), ["ACCESS_DENIED", "SCHEMA_MISMATCH"]);
    return true;
  });
  text = "剩余额度：18";
  assert.equal((await collectProvider(config)).status, "ok");
});

test("visit and login failures retain the last good balance and keep separate timestamps", async () => {
  const { errorSnapshot, snapshotHealth } = await import("../extension/src/shared/snapshots.js");
  const config = { id: "relay", type: "page", name: "Test", targetUrl: "https://relay.test/" };
  const previous = { updatedAt: "2025-01-01T00:00:00Z", balances: [{ value: "18" }] };
  for (const [code, group, label] of [
    ["NEEDS_VISIT", "visit", "待访问"], ["NOT_LOGGED_IN", "login", "需要登录"],
    ["ACCESS_DENIED", "error", "访问受限"], ["TIMEOUT", "error", "检查超时"]
  ]) {
    const failed = errorSnapshot(config, previous, { code, message: "failed" });
    assert.equal(failed.updatedAt, previous.updatedAt);
    assert.ok(Date.parse(failed.checkedAt) > Date.parse(failed.updatedAt));
    assert.deepEqual(failed.balances, previous.balances);
    assert.deepEqual(snapshotHealth(failed), { group, label });
  }
  assert.equal(snapshotHealth({ status: "needs_visit" }).group, "visit");
  assert.equal(snapshotHealth({ status: "needs_login" }).group, "login");
  assert.equal(snapshotHealth({ status: "idle" }).group, "idle");
});

test("a rendered login title is recognized before the page body loads", async t => {
  const { collectProvider } = await import("../extension/src/providers/index.js");
  const url = "https://relay.test/dashboard";
  const original = globalThis.chrome;
  globalThis.chrome = {
    tabs: { async query() { return [{ id: 1, url }]; } },
    scripting: { async executeScript() { return [{ result: { title: "Login | Relay", url, text: "" } }]; } }
  };
  t.after(() => { globalThis.chrome = original; });
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected fetch"); });
  await assert.rejects(collectProvider({
    id: "relay", type: "page", name: "Test", targetUrl: url,
    parserRules: { loginHints: ["Login"], balances: [{ label: "余额", pattern: "余额" }] }
  }), { code: "NOT_LOGGED_IN" });
  assert.equal(fetch.mock.callCount(), 0);
});
