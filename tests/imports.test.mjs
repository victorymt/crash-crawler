import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("extension modules import without syntax errors", async () => {
  await import("../extension/src/shared/config.js");
  await import("../extension/src/shared/provider_groups.js");
  await import("../extension/src/shared/channels.js");
  await import("../extension/src/shared/snapshots.js");
  await import("../extension/src/shared/parsers.js");
});

test("normalizeProviderConfig preserves parser rules", async () => {
  const { normalizeProviderConfig, originsForConfig } = await import("../extension/src/shared/config.js");
  const config = normalizeProviderConfig({
    id: "generic",
    name: "Generic",
    type: "page",
    targetUrl: "https://example.test",
    parserRules: {
      loginHints: ["Login"],
      balances: [{ label: "余额", pattern: "balance" }]
    }
  });
  assert.equal(config.type, "page");
  assert.equal(config.parserRules.loginHints[0], "Login");
  assert.equal(config.parserRules.balances[0].label, "余额");
  const snakeCaseConfig = normalizeProviderConfig({
    id: "snake",
    type: "page",
    target_url: "https://example.test/dashboard",
    secondary_urls: [{ label: "详情", url: "https://example.test/detail" }]
  });
  assert.equal(snakeCaseConfig.targetUrl, "https://example.test/dashboard");
  assert.equal(snakeCaseConfig.secondaryUrls[0].url, "https://example.test/detail");
  assert.equal(snakeCaseConfig.secondaryUrls[0].id, "page-1");
  assert.deepEqual(originsForConfig(snakeCaseConfig), ["https://example.test/*"]);
  assert.throws(() => normalizeProviderConfig({
    id: "invalid-selector-rule",
    type: "page",
    targetUrl: "https://example.test",
    parserRules: { balances: [{ label: "余额" }] }
  }), /requires a CSS selector/);
});

test("provider imports reject unsupported schema versions", async () => {
  const { normalizeProviderConfig, providersFromImportDocument } = await import("../extension/src/shared/config.js");
  assert.throws(() => providersFromImportDocument({ schemaVersion: 99, providers: [] }), /Unsupported provider schemaVersion/);
  assert.throws(() => normalizeProviderConfig({
    schemaVersion: 99,
    id: "future",
    name: "Future",
    type: "page",
    targetUrl: "https://example.test",
    parserRules: { balances: [], quotas: [], textMetrics: [] }
  }), /Unsupported provider schemaVersion/);
});

test("page provider template generates a unique id", async () => {
  const { mergeProviderEnabledStates, metricRuleTemplate, newApiProviderTemplate, pageProviderTemplate, ruleFormValuesToRule, sub2ApiProviderTemplate } = await import("../extension/src/options/options.js");
  const template = pageProviderTemplate([
    { id: "page-provider-1" },
    { id: "page-provider-2" }
  ]);
  assert.equal(template.id, "page-provider-3");
  assert.equal(template.type, "page");
  assert.equal(template.refreshOnVisit, false);
  assert.equal(template.schemaVersion, 5);
  assert.equal(template.note, "");
  assert.equal(template.group, "");
  assert.equal(template.rechargeRatio, 1);
  assert.deepEqual(template.parserRules.quotas, []);
  const newApiTemplate = newApiProviderTemplate([{ id: "newapi-1" }]);
  assert.equal(newApiTemplate.id, "newapi-2");
  assert.equal(newApiTemplate.type, "newapi");
  assert.equal(newApiTemplate.mode, "api_then_page");
  assert.equal(newApiTemplate.parserRules.balances[0].id, "newapi-balance");
  const sub2ApiTemplate = sub2ApiProviderTemplate([{ id: "sub2api-1" }]);
  assert.equal(sub2ApiTemplate.id, "sub2api-2");
  assert.equal(sub2ApiTemplate.type, "sub2api");
  assert.equal(sub2ApiTemplate.mode, "api_then_page");
  assert.equal(sub2ApiTemplate.parserRules.balances[0].id, "sub2api-balance");
  assert.equal(metricRuleTemplate("quotas").mode, "combined");
  assert.deepEqual(ruleFormValuesToRule("quotas", "quota-1", {
    label: "月度用量", pageId: "main", mode: "separate", currency: "USDT",
    usedSelector: ".used", usedAttribute: "value", usedIndex: "2",
    limitSelector: ".limit", limitAttribute: "aria-label", limitIndex: "3",
    usedGroup: "1", limitGroup: "1"
  }), {
    id: "quota-1", pageId: "main", label: "月度用量", mode: "separate",
    usedSelector: ".used", usedAttribute: "value", usedIndex: 2,
    limitSelector: ".limit", limitAttribute: "aria-label", limitIndex: 3,
    currency: "USDT", usedGroup: 1, limitGroup: 1
  });
  assert.deepEqual(mergeProviderEnabledStates([
    { id: "second", enabled: true },
    { id: "first", enabled: true }
  ], [
    { id: "first", enabled: false },
    { id: "second", enabled: true }
  ]), [
    { id: "second", enabled: true },
    { id: "first", enabled: false }
  ]);
});

test("options page uses a structured provider editor", async () => {
  const html = await readFile(new URL("../extension/src/options/options.html", import.meta.url), "utf8");
  assert.match(html, /id="source-target-url"/);
  assert.match(html, /id="source-refresh-on-visit"/);
  assert.match(html, /id="source-recharge-ratio"/);
  assert.match(html, /id="source-group"/);
  assert.match(html, /id="source-note"/);
  assert.match(html, /id="provider-groups"/);
  assert.match(html, /data-editor-action="add-balance"/);
  assert.match(html, /data-editor-action="add-quota"/);
  assert.doesNotMatch(html, /id="source-json"/);

  const [, idPattern] = html.match(/<input id="source-id"[^>]*pattern="([^"]+)"/) || [];
  assert.ok(idPattern);
  const providerIdPattern = new RegExp(`^(?:${idPattern})$`, "v");
  assert.equal(providerIdPattern.test("provider-1.test_value"), true);
  assert.equal(providerIdPattern.test("provider id"), false);
  assert.equal(providerIdPattern.test("provider/id"), false);
});

test("provider notes are editable and visible across provider surfaces", async () => {
  const optionsHtml = await readFile(new URL("../extension/src/options/options.html", import.meta.url), "utf8");
  const optionsScript = await readFile(new URL("../extension/src/options/options.js", import.meta.url), "utf8");
  const popupScript = await readFile(new URL("../extension/src/popup/popup.js", import.meta.url), "utf8");
  const settingsHtml = await readFile(new URL("../static/settings.html", import.meta.url), "utf8");
  const settingsScript = await readFile(new URL("../static/settings.js", import.meta.url), "utf8");
  const dashboardScript = await readFile(new URL("../static/dashboard.js", import.meta.url), "utf8");

  assert.match(optionsHtml, /id="source-note"[^>]*maxlength="1000"/);
  assert.match(settingsHtml, /id="provider-note"[^>]*maxlength="1000"/);
  assert.match(optionsScript, /config\.note \? `<div class="provider-note"/);
  assert.match(settingsScript, /config\.note \? `<span class="config-note"/);
  assert.match(popupScript, /config\.note \? `<div class="provider-note"/);
  assert.match(dashboardScript, /config\.note \? `<div class="provider-note"/);
});

test("manifest declares optional host permissions for user sources", async () => {
  const manifest = JSON.parse(await readFile(new URL("../extension/manifest.json", import.meta.url), "utf8"));
  assert.deepEqual(manifest.optional_host_permissions, ["https://*/*", "http://*/*"]);
  assert.ok(manifest.icons["128"]);
  assert.ok(manifest.action.default_icon["32"]);
  assert.ok(manifest.permissions.includes("alarms"));
  assert.ok(manifest.permissions.includes("activeTab"));
  assert.equal(manifest.permissions.includes("tabs"), false);
});

test("options page exposes auto-refresh interval control", async () => {
  const html = await readFile(new URL("../extension/src/options/options.html", import.meta.url), "utf8");
  assert.match(html, /id="auto-refresh-minutes"/);
  assert.match(html, /id="collapse-provider-groups"/);
  assert.match(html, /value="30"/);
});

test("channel ranking lives on a dedicated extension page", async () => {
  const popupHtml = await readFile(new URL("../extension/src/popup/popup.html", import.meta.url), "utf8");
  const popupScript = await readFile(new URL("../extension/src/popup/popup.js", import.meta.url), "utf8");
  const channelsHtml = await readFile(new URL("../extension/src/channels/channels.html", import.meta.url), "utf8");
  const channelsScript = await readFile(new URL("../extension/src/channels/channels.js", import.meta.url), "utf8");
  const localChannelsScript = await readFile(new URL("../static/channels.js", import.meta.url), "utf8");

  assert.match(popupHtml, /id="channels"/);
  assert.match(popupHtml, /id="retry-failed"/);
  assert.match(popupHtml, /id="refresh-progress"/);
  assert.doesNotMatch(popupHtml, /id="channel-results"/);
  assert.match(popupScript, /src\/channels\/channels\.html/);
  assert.match(channelsHtml, /id="channel-model"/);
  assert.match(channelsHtml, /id="channel-status"/);
  assert.match(channelsHtml, /id="channel-availability"/);
  assert.match(channelsHtml, /id="channel-rate"/);
  assert.match(channelsHtml, /id="channel-provider"/);
  assert.match(channelsHtml, /id="channel-results"/);
  assert.match(channelsHtml, /id="retry-channel-failed"/);
  assert.match(channelsHtml, /id="cancel-channel-refresh"/);
  assert.match(channelsHtml, /id="channel-refresh-progress"/);
  assert.match(channelsScript, /listChannels/);
  assert.match(channelsScript, /statusTimelineHtml/);
  assert.match(channelsScript, /settings:save/);
  assert.match(channelsScript, /providers:refreshChannels/);
  assert.match(channelsScript, /providers:refreshFailedChannels/);
  assert.match(channelsScript, /providers:cancelRefresh/);
  assert.match(channelsScript, /providers:refreshStatus/);
  assert.match(channelsScript, /data-provider-id/);
  assert.match(channelsScript, /retryPendingProviders/);
  assert.match(localChannelsScript, /data-provider-id/);
  assert.match(localChannelsScript, /retryPendingProviders/);
  assert.match(localChannelsScript, /\/api\/sync-auth/);
});

test("popup can detect and add the current relay site", async () => {
  const html = await readFile(new URL("../extension/src/popup/popup.html", import.meta.url), "utf8");
  const script = await readFile(new URL("../extension/src/popup/popup.js", import.meta.url), "utf8");

  assert.match(html, /id="add-current-page"/);
  assert.match(script, /chrome\.tabs\.query\(\{ active: true, currentWindow: true \}\)/);
  assert.match(script, /chrome\.permissions\.request/);
  assert.match(script, /providers:addCurrentPage/);
});

test("provider grouping is exposed in settings and the popup", async () => {
  const optionsScript = await readFile(new URL("../extension/src/options/options.js", import.meta.url), "utf8");
  const popupScript = await readFile(new URL("../extension/src/popup/popup.js", import.meta.url), "utf8");

  assert.match(optionsScript, /data-layout-action/);
  assert.match(optionsScript, /data-drag-group/);
  assert.match(optionsScript, /data-provider-drag/);
  assert.match(optionsScript, /config:save/);
  assert.match(optionsScript, /filterProvidersBySearch/);
  assert.match(popupScript, /filterProvidersBySearch/);
  assert.match(popupScript, /if \(!searching && providerView === "all"\) syncGroupCollapseState\(groups\)/);
  assert.match(popupScript, /const collapsed = !searching && collapsedGroups\.has\(group\.name\)/);
  assert.match(popupScript, /classList\.toggle\("collapsed", collapsed\)/);
  assert.doesNotMatch(popupScript, /else collapsedGroups\.add\(groupName\);\s*render\(\)/);
  assert.match(popupScript, /getElementById\("provider-list"\)\.scrollTop = 0/);
  assert.match(popupScript, /groupProviderConfigs/);
  assert.match(popupScript, /data-toggle-provider-group/);

  const optionsHtml = await readFile(new URL("../extension/src/options/options.html", import.meta.url), "utf8");
  const popupHtml = await readFile(new URL("../extension/src/popup/popup.html", import.meta.url), "utf8");
  const popupCss = await readFile(new URL("../extension/src/popup/popup.css", import.meta.url), "utf8");
  assert.match(optionsHtml, /id="provider-search"/);
  assert.match(popupHtml, /id="provider-search"/);
  assert.match(popupCss, /body \{[^}]*width:\s*720px;[^}]*height:\s*600px/s);
  assert.doesNotMatch(popupCss, /width:\s*100vw/);
  assert.doesNotMatch(popupCss, /max-(?:width|height):\s*100v[wh]/);
  assert.match(popupCss, /grid-template-rows:\s*auto minmax\(0, 1fr\)/);
  assert.match(popupCss, /scrollbar-gutter:\s*stable/);
  assert.match(popupCss, /\.provider-search-field input \{[^}]*min-height:\s*32px/s);
});

test("options page exposes export all sources control", async () => {
  const html = await readFile(new URL("../extension/src/options/options.html", import.meta.url), "utf8");
  const script = await readFile(new URL("../extension/src/options/options.js", import.meta.url), "utf8");
  assert.match(html, /id="export-all-sources"/);
  assert.match(html, /id="add-newapi-provider"/);
  assert.match(html, /id="add-sub2api-provider"/);
  assert.match(script, /function exportAllSources/);
  assert.match(script, /newApiProviderTemplate/);
  assert.match(script, /sub2ApiProviderTemplate/);
  assert.match(script, /config:get/);
  assert.match(script, /providers\.provider\.json/);
});

test("badgeFromSnapshots prioritizes errors then recharge", async () => {
  const { badgeFromSnapshots } = await import("../extension/src/shared/snapshots.js");
  assert.equal(badgeFromSnapshots([]).text, "");
  assert.equal(badgeFromSnapshots([
    { status: "ok", recommendation: "ok" },
    { status: "error", recommendation: "watch" },
    { status: "ok", recommendation: "recharge" }
  ]).text, "1");
  assert.equal(badgeFromSnapshots([
    { status: "ok", recommendation: "recharge" },
    { status: "ok", recommendation: "recharge" }
  ]).color, "#d97706");
});

test("popup quota summary preserves prefix and suffix currencies", async () => {
  const source = await readFile(new URL("../extension/src/popup/popup.js", import.meta.url), "utf8");
  const moduleSource = source
    .slice(0, source.indexOf("function metricHtml"))
    .replace(/^import[^\n]+\n/gm, "");
  const moduleUrl = `data:text/javascript,${encodeURIComponent(moduleSource)}`;
  const { quotaSummary } = await import(moduleUrl);
  assert.equal(quotaSummary("$50.15 / $50.00"), "$50.15 / $50.00 · 超出 $0.15");
  assert.equal(quotaSummary("12.00 USDT / 20.00 USDT"), "12.00 USDT / 20.00 USDT · 剩余 8.00 USDT");
});
