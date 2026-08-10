let configs = [];
let settings = {};
let providerDefinitions = [];
let hasDeepseekKey = false;
let editingId = "";
let activeOperation = false;
let lastConfigLoadAt = 0;
let configReloadPromise = null;
let providerSearchQuery = "";
const selectedIds = new Set();
const requestJson = window.providerApi.requestJson;

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"
  })[char]);
}

function setMessage(message, isError = false) {
  const node = document.getElementById("message");
  node.textContent = message || "";
  node.classList.toggle("error", isError);
}

function setControlsDisabled(disabled) {
  document.querySelectorAll("button, input, select, textarea").forEach((node) => { node.disabled = disabled; });
}

function providerRow(config, index) {
  return `<div class="provider-config-row${config.enabled ? "" : " disabled"}" data-provider="${escapeHtml(config.id)}">
    <label class="provider-select" title="选择 ${escapeHtml(config.name)}"><input type="checkbox" data-select ${selectedIds.has(config.id) ? "checked" : ""}></label>
    <span class="config-identity">
      <strong>${escapeHtml(config.name)}</strong>
      <small>${escapeHtml(config.group || "未分组")} · ${escapeHtml(config.target_url)}</small>
      ${config.note ? `<span class="config-note" title="${escapeHtml(config.note)}">${escapeHtml(config.note)}</span>` : ""}
    </span>
    <span class="type-tag">${escapeHtml(config.type)}</span>
    <span class="ratio-cell">充值 1:${escapeHtml(config.recharge_ratio)}</span>
    <span class="enabled-cell">${config.enabled ? "已启用" : "已停用"}</span>
    <span class="config-actions">
      <span class="order-actions">
        <button type="button" class="compact" data-move="up" title="上移" ${index === 0 ? "disabled" : ""}>上移</button>
        <button type="button" class="compact" data-move="down" title="下移" ${index === configs.length - 1 ? "disabled" : ""}>下移</button>
      </span>
      <button type="button" class="compact" data-edit>编辑</button>
    </span>
  </div>`;
}

function render() {
  const visibleConfigs = window.providerSearch.filterProviders(configs, providerSearchQuery);
  document.getElementById("provider-list").innerHTML = visibleConfigs.length
    ? visibleConfigs.map((config) => providerRow(config, configs.indexOf(config))).join("")
    : `<div class="empty">${configs.length ? "未找到匹配的 Provider" : "没有 Provider 配置"}</div>`;
  const groups = [...new Set(configs.map((config) => config.group).filter(Boolean))];
  document.getElementById("group-options").innerHTML = groups.map((group) => `<option value="${escapeHtml(group)}"></option>`).join("");
  document.getElementById("selection-meta").textContent = selectedIds.size ? `已选择 ${selectedIds.size} 个 Provider` : "未选择 Provider";
  document.getElementById("provider-search-meta").textContent = providerSearchQuery.trim()
    ? `${visibleConfigs.length} / ${configs.length} 个 Provider`
    : `${configs.length} 个 Provider`;
  const selectAll = document.getElementById("select-all");
  const selectedVisibleCount = visibleConfigs.filter((config) => selectedIds.has(config.id)).length;
  selectAll.checked = visibleConfigs.length > 0 && selectedVisibleCount === visibleConfigs.length;
  selectAll.indeterminate = selectedVisibleCount > 0 && selectedVisibleCount < visibleConfigs.length;
  document.getElementById("auto-refresh").value = String(settings.auto_refresh_minutes || 0);
  setControlsDisabled(activeOperation);
}

async function loadConfig() {
  const data = await requestJson("/api/config");
  configs = data.configs || [];
  settings = data.settings || {};
  providerDefinitions = data.providerDefinitions || [];
  hasDeepseekKey = Boolean(data.has_deepseek_key);
  lastConfigLoadAt = Date.now();
  for (const id of [...selectedIds]) if (!configs.some((config) => config.id === id)) selectedIds.delete(id);
  render();
}

async function loadLocalSyncToken() {
  const data = await requestJson("/api/local-sync/token");
  const field = document.getElementById("local-sync-token");
  if (field) field.value = data.token || "";
  const meta = document.getElementById("local-sync-meta");
  if (meta) meta.textContent = data.revision ? `当前配置版本 ${data.revision}` : "";
}

async function rotateLocalSyncToken() {
  const response = await requestJson("/api/local-sync/token", {
    method: "POST",
    headers: { "X-Local-Sync-Rotate": "1" },
    body: "{}"
  });
  document.getElementById("local-sync-token").value = response.token || "";
  document.getElementById("local-sync-meta").textContent = "令牌已重新生成，旧扩展令牌立即失效。";
}

async function runMutation(message, operation) {
  if (activeOperation) return;
  activeOperation = true;
  setControlsDisabled(true);
  setMessage(message);
  try {
    const resultMessage = await operation();
    await loadConfig();
    window.providerConfigEvents?.notify();
    setMessage(typeof resultMessage === "string" ? resultMessage : "已保存");
  } catch (error) {
    setMessage(error.message || "操作失败", true);
    throw error;
  } finally {
    activeOperation = false;
    setControlsDisabled(false);
  }
}

function reloadConfigIfVisible(force = false) {
  if (
    activeOperation
    || document.visibilityState === "hidden"
    || document.querySelector("dialog[open]")
    || configReloadPromise
  ) return;
  if (!force && Date.now() - lastConfigLoadAt < 1000) return;
  configReloadPromise = loadConfig()
    .catch((error) => setMessage(error.message || "读取配置失败", true))
    .finally(() => { configReloadPromise = null; });
}

async function replaceConfigs(nextConfigs) {
  await requestJson("/api/config/providers", {
    method: "POST",
    body: JSON.stringify({ providers: nextConfigs })
  });
}

function parseJsonField(id, fallback) {
  const value = document.getElementById(id).value.trim();
  if (!value) return fallback;
  try {
    return JSON.parse(value);
  } catch (error) {
    throw new Error(`${id === "parser-rules" ? "解析规则" : "附加页面"} JSON 格式错误: ${error.message}`);
  }
}

function updateEditorPanels() {
  const type = document.getElementById("provider-type").value;
  document.getElementById("page-panel").hidden = type !== "page";
  document.getElementById("newapi-panel").hidden = type !== "newapi";
  document.getElementById("deepseek-panel").hidden = type !== "deepseek";
}

function openEditor(config = null) {
  editingId = config?.id || "";
  document.getElementById("editor-title").textContent = config ? `编辑 ${config.name}` : "新增 Provider";
  document.getElementById("provider-id").value = config?.id || "";
  document.getElementById("provider-id").readOnly = Boolean(config);
  document.getElementById("provider-name").value = config?.name || "";
  document.getElementById("provider-note").value = config?.note || "";
  document.getElementById("provider-type").value = config?.type || "page";
  document.getElementById("provider-group").value = config?.group || "";
  document.getElementById("provider-url").value = config?.target_url || "";
  document.getElementById("provider-ratio").value = String(config?.recharge_ratio || 1);
  document.getElementById("provider-enabled").checked = config?.enabled !== false;
  document.getElementById("quota-per-unit").value = String(config?.quota_per_unit || 500000);
  document.getElementById("secondary-urls").value = config?.secondary_urls?.length ? JSON.stringify(config.secondary_urls, null, 2) : "";
  document.getElementById("parser-rules").value = config?.parser_rules ? JSON.stringify(config.parser_rules, null, 2) : "";
  document.getElementById("deepseek-key").value = "";
  document.getElementById("deepseek-key-status").textContent = hasDeepseekKey ? "已保存本地密钥" : "尚未保存本地密钥";
  document.getElementById("clear-deepseek-key").hidden = !hasDeepseekKey;
  document.getElementById("delete-zone").hidden = !config;
  updateEditorPanels();
  document.getElementById("provider-dialog").showModal();
}

function closeEditor() {
  document.getElementById("provider-dialog").close();
  editingId = "";
}

function editorProvider() {
  const type = document.getElementById("provider-type").value;
  const previous = configs.find((config) => config.id === editingId) || {};
  const sameType = previous.type === type;
  const defaultMode = providerDefinitions.find((definition) => definition.type === type)
    ?.defaultMode || "page";
  const provider = {
    ...previous,
    id: document.getElementById("provider-id").value.trim(),
    name: document.getElementById("provider-name").value.trim(),
    note: document.getElementById("provider-note").value,
    type,
    target_url: document.getElementById("provider-url").value.trim(),
    group: document.getElementById("provider-group").value.trim(),
    recharge_ratio: Number(document.getElementById("provider-ratio").value),
    enabled: document.getElementById("provider-enabled").checked,
    mode: sameType && previous.mode ? previous.mode : defaultMode
  };
  if (type === "newapi") provider.quota_per_unit = Number(document.getElementById("quota-per-unit").value);
  else delete provider.quota_per_unit;
  if (type === "page") {
    provider.secondary_urls = parseJsonField("secondary-urls", []);
    provider.parser_rules = parseJsonField("parser-rules", {});
  } else if (!sameType) {
    delete provider.parser_rules;
  }
  return provider;
}

document.getElementById("provider-list").addEventListener("click", (event) => {
  const row = event.target.closest("[data-provider]");
  if (!row) return;
  const id = row.dataset.provider;
  if (event.target.closest("[data-edit]")) {
    openEditor(configs.find((config) => config.id === id));
    return;
  }
  const move = event.target.closest("[data-move]")?.dataset.move;
  if (!move) return;
  const index = configs.findIndex((config) => config.id === id);
  const target = move === "up" ? index - 1 : index + 1;
  if (index < 0 || target < 0 || target >= configs.length) return;
  const next = [...configs];
  [next[index], next[target]] = [next[target], next[index]];
  runMutation("正在保存排序...", () => replaceConfigs(next)).catch(() => {});
});

document.getElementById("provider-list").addEventListener("change", (event) => {
  if (!event.target.matches("[data-select]")) return;
  const id = event.target.closest("[data-provider]").dataset.provider;
  if (event.target.checked) selectedIds.add(id); else selectedIds.delete(id);
  render();
});

document.getElementById("select-all").addEventListener("change", (event) => {
  const visibleConfigs = window.providerSearch.filterProviders(configs, providerSearchQuery);
  visibleConfigs.forEach((config) => {
    if (event.target.checked) selectedIds.add(config.id);
    else selectedIds.delete(config.id);
  });
  render();
});

document.getElementById("provider-search").addEventListener("input", (event) => {
  providerSearchQuery = event.target.value;
  render();
});

document.getElementById("move-selected").addEventListener("click", () => {
  if (!selectedIds.size) return setMessage("请先选择 Provider", true);
  const group = document.getElementById("bulk-group").value.trim();
  const next = configs.map((config) => selectedIds.has(config.id) ? { ...config, group } : config);
  runMutation("正在移动 Provider...", async () => {
    await replaceConfigs(next);
    selectedIds.clear();
  }).catch(() => {});
});

document.getElementById("provider-form").addEventListener("submit", (event) => {
  event.preventDefault();
  let provider;
  try { provider = editorProvider(); } catch (error) { return setMessage(error.message, true); }
  const key = document.getElementById("deepseek-key").value.trim();
  runMutation("正在保存 Provider...", async () => {
    await requestJson("/api/config/provider", { method: "POST", body: JSON.stringify({ provider }) });
    if (provider.type === "deepseek" && key) {
      await requestJson("/api/secrets/deepseek", { method: "POST", body: JSON.stringify({ value: key }) });
    }
    closeEditor();
  }).catch(() => {});
});

document.getElementById("delete-provider").addEventListener("click", () => {
  const config = configs.find((item) => item.id === editingId);
  if (!config || !window.confirm(`确定删除 ${config.name}？`)) return;
  runMutation("正在删除 Provider...", async () => {
    await requestJson(`/api/config/providers/${encodeURIComponent(config.id)}`, { method: "DELETE" });
    closeEditor();
  }).catch(() => {});
});

document.getElementById("clear-deepseek-key").addEventListener("click", () => {
  if (!window.confirm("确定清除本地 DeepSeek API Key？")) return;
  runMutation("正在清除 DeepSeek 密钥...", async () => {
    await requestJson("/api/secrets/deepseek", { method: "DELETE" });
    hasDeepseekKey = false;
    document.getElementById("deepseek-key-status").textContent = "尚未保存本地密钥";
    document.getElementById("clear-deepseek-key").hidden = true;
  }).catch(() => {});
});

document.getElementById("save-settings").addEventListener("click", () => {
  const next = { auto_refresh_minutes: Number(document.getElementById("auto-refresh").value) };
  runMutation("正在保存自动刷新设置...", () => requestJson("/api/config/settings", {
    method: "POST", body: JSON.stringify({ settings: next })
  })).catch(() => {});
});
document.getElementById("rotate-local-sync-token").addEventListener("click", () => runMutation("正在重新生成同步令牌...", rotateLocalSyncToken));

document.getElementById("export-config").addEventListener("click", () => {
  const portableConfigs = configs.map((config) => ({
    schemaVersion: 5,
    id: config.id,
    name: config.name,
    note: config.note || "",
    group: config.group || "",
    type: config.type,
    targetUrl: config.target_url,
    rechargeRatio: config.recharge_ratio,
    enabled: config.enabled !== false,
    refreshOnVisit: config.refresh_on_visit === true,
    mode: config.mode,
    secondaryUrls: config.secondary_urls || [],
    ...(config.parser_rules ? { parserRules: config.parser_rules } : {}),
    ...(config.type === "newapi" ? { quotaPerUnit: config.quota_per_unit || 500000 } : {})
  }));
  const blob = new Blob([JSON.stringify(portableConfigs, null, 2) + "\n"], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "provider-usage-hub.json";
  link.click();
  URL.revokeObjectURL(url);
});

function providersFromImportDocument(documentData) {
  if (Array.isArray(documentData)) return documentData;
  const schemaVersion = documentData?.schemaVersion ?? documentData?.schema_version;
  if (schemaVersion != null && ![1, 2, 3, 4, 5].includes(schemaVersion)) {
    throw new Error(`不支持的 Provider schemaVersion：${schemaVersion}`);
  }
  if (documentData && Array.isArray(documentData.providers)) return documentData.providers;
  if (documentData?.id != null) return [documentData];
  throw new Error("导入内容必须是 Provider、Provider 数组或包含 providers 的对象");
}

function closeImportDialog() {
  document.getElementById("import-dialog").close();
}

function setImportMessage(message, isError = false) {
  const node = document.getElementById("import-message");
  node.textContent = message || "";
  node.classList.toggle("error", isError);
}

document.getElementById("import-config").addEventListener("click", () => {
  document.getElementById("import-json").value = "";
  document.getElementById("import-mode").value = "merge";
  setImportMessage("");
  document.getElementById("import-dialog").showModal();
});
document.getElementById("choose-import-file").addEventListener("click", () => document.getElementById("import-file").click());
document.getElementById("import-file").addEventListener("change", async (event) => {
  const [file] = event.target.files;
  event.target.value = "";
  if (!file) return;
  try {
    const text = await file.text();
    JSON.parse(text);
    document.getElementById("import-json").value = text;
  } catch (error) {
    setImportMessage(`读取导入文件失败：${error.message}`, true);
  }
});
document.getElementById("import-form").addEventListener("submit", (event) => {
  event.preventDefault();
  let providers;
  try {
    providers = providersFromImportDocument(JSON.parse(document.getElementById("import-json").value));
  } catch (error) {
    return setImportMessage(`导入 JSON 无效：${error.message}`, true);
  }
  const mode = document.getElementById("import-mode").value;
  setImportMessage("正在校验并导入 Provider...");
  runMutation("正在导入 Provider...", async () => {
    const data = await requestJson("/api/config/providers", {
      method: "POST",
      body: JSON.stringify({ providers, importMode: mode })
    });
    closeImportDialog();
    const summary = data.summary || {};
    const parts = [`新增 ${summary.added || 0}`, `更新 ${summary.updated || 0}`, `未变化 ${summary.unchanged || 0}`];
    if (summary.removed) parts.push(`删除 ${summary.removed}`);
    return `导入完成：${parts.join("，")}`;
  }).catch((error) => setImportMessage(error.message || "导入失败", true));
});
document.getElementById("close-import").addEventListener("click", closeImportDialog);
document.getElementById("cancel-import").addEventListener("click", closeImportDialog);
document.getElementById("import-dialog").addEventListener("click", (event) => {
  if (event.target === event.currentTarget) closeImportDialog();
});

document.getElementById("add-provider").addEventListener("click", () => openEditor());
document.getElementById("provider-type").addEventListener("change", updateEditorPanels);
document.getElementById("close-editor").addEventListener("click", closeEditor);
document.getElementById("cancel-editor").addEventListener("click", closeEditor);
document.getElementById("provider-dialog").addEventListener("click", (event) => {
  if (event.target === event.currentTarget) closeEditor();
});
window.providerConfigEvents?.subscribe(() => reloadConfigIfVisible(true));
window.addEventListener("focus", () => reloadConfigIfVisible());
document.addEventListener("visibilitychange", () => reloadConfigIfVisible());

Promise.all([loadConfig(), loadLocalSyncToken()]).catch((error) => setMessage(error.message || "读取配置失败", true));
