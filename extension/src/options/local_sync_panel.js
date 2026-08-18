function syncSummary(summary = {}) {
  const parts = [`新增 ${summary.added || 0}`, `更新 ${summary.updated || 0}`, `未变化 ${summary.unchanged || 0}`];
  if (summary.removed) parts.push(`删除 ${summary.removed}`);
  return parts.join("，");
}

export function createLocalSyncController(deps) {
  const {
    document,
    window,
    schemaVersion,
    originsForConfig,
    getLocalSyncSettings,
    saveLocalSyncSettings,
    requestLocalSyncPermission,
    localSyncRequest,
    previewProviderConfigs,
    sendMessage,
    requestOrigins,
    load,
    setMessage,
    withOperationLock
  } = deps;
  let settings = null;

  function render() {
    if (!settings) return;
    document.getElementById("local-sync-url").value = settings.url;
    document.getElementById("local-sync-token").value = settings.token;
  }

  async function read() {
    settings = await getLocalSyncSettings();
    render();
  }

  async function saveForm() {
    settings = await saveLocalSyncSettings({
      url: document.getElementById("local-sync-url").value,
      token: document.getElementById("local-sync-token").value
    });
    if (!await requestLocalSyncPermission(settings.url)) {
      throw new Error("未授予本地 Web 访问权限");
    }
    render();
  }

  async function pull() {
    await saveForm();
    const remote = await localSyncRequest(settings, "/api/local-sync/config");
    const mode = document.getElementById("local-sync-mode").value;
    const preview = await previewProviderConfigs(remote.providers, { mode, allowBuiltins: true });
    const confirmed = window.confirm(`本地 Web 配置版本 ${remote.revision}\n${syncSummary(preview.summary)}\n\n确认导入到扩展？`);
    if (!confirmed) return;
    await requestOrigins(remote.providers.flatMap(originsForConfig));
    const response = await sendMessage({
      type: "config:importProviders",
      providers: remote.providers,
      mode,
      allowBuiltins: true
    });
    await load();
    setMessage(`已从本地 Web 导入：${syncSummary(response.summary)}。`);
  }

  async function push() {
    await saveForm();
    const mode = document.getElementById("local-sync-mode").value;
    const response = await sendMessage({ type: "config:get" });
    const documentData = { schemaVersion, providers: response.configs };
    const preview = await localSyncRequest(settings, "/api/local-sync/preview", {
      method: "POST",
      body: JSON.stringify({ document: documentData, importMode: mode })
    });
    const confirmed = window.confirm(`本地 Web 当前版本 ${preview.revision}\n${syncSummary(preview.summary)}\n\n确认推送到本地 Web？`);
    if (!confirmed) return;
    const applied = await localSyncRequest(settings, "/api/local-sync/apply", {
      method: "POST",
      body: JSON.stringify({ document: documentData, importMode: mode, expectedRevision: preview.revision })
    });
    const auth = await sendMessage({ type: "localSync:getAuthSessions" });
    const authResult = await localSyncRequest(settings, "/api/local-sync/auth", {
      method: "POST",
      body: JSON.stringify({ sessions: auth.sessions || [] })
    });
    const authText = authResult.synced
      ? `，同步 ${authResult.synced} 个 Provider 登录会话`
      : "，没有可同步的 Provider 登录会话";
    setMessage(`已推送到本地 Web：${syncSummary(applied.summary)}${authText}。`);
  }

  function openPairingPage() {
    const url = document.getElementById("local-sync-url").value.trim() || "http://127.0.0.1:19765";
    try {
      const parsed = new URL(url);
      window.open(`${parsed.origin}/settings#local-sync`, "_blank", "noopener,noreferrer");
    } catch (error) {
      setMessage(error.message || "本地 Web 地址无效", true);
    }
  }

  function run(operation, message) {
    return withOperationLock(async () => {
      try {
        setMessage(message);
        await operation();
      } catch (error) {
        setMessage(error.message || "同步失败", true);
      }
    });
  }

  return { read, pull, push, openPairingPage, run };
}
