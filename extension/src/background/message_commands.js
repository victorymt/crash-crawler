/** Build the service-worker command table from its stateful operations. */
export function createMessageCommandHandlers(deps) {
  const {
    listProviders,
    getMonitoredConfigs,
    openSite,
    updateNavigation,
    refreshProvider,
    refreshAllProvidersExclusive,
    refreshFailedProvidersExclusive,
    getRefreshRun,
    cancelRefreshBatch,
    refreshChannelProvidersExclusive,
    refreshFailedChannelProvidersExclusive,
    getExtensionSettings,
    saveExtensionSettings,
    syncAutoRefreshAlarm,
    getProviderConfigs,
    collectLocalSyncAuthSessions,
    mutateConfigs,
    saveProviderConfigs,
    syncVisitObserver,
    syncBadgeFromStorage,
    saveProviderConfig,
    importProviderConfig,
    importProviderConfigs,
    deleteProviderConfig,
    clearProviderSessionHints,
    exportProviderConfig,
    testProvider,
    addDetectedProvider,
    observedPageUrl,
    refreshObservedProviders,
    setSecret,
    deleteSecret
  } = deps;
  return {
    "navigation:open": message => openSite(message.id, message.background === true),
    "navigation:openProviders": message => deps.openProviders(message.loginOnly === true),
    "navigation:change": async message => {
      const id = await updateNavigation(message.change);
      if (message.change.action === "mode") {
        if (message.change.enabled) cancelRefreshBatch();
        await syncAutoRefreshAlarm();
      }
      if (message.change.action === "mode" || (message.change.action === "save" && message.change.id)) {
        await syncVisitObserver();
        await syncBadgeFromStorage();
      }
      return { id };
    },
    "providers:list": () => listProviders(),
    "providers:refresh": async (message) => ({ provider: await refreshProvider(message.providerId) }),
    "providers:refreshAll": async () => {
      const providers = await refreshAllProvidersExclusive({
        trigger: "manual",
        tabPolicy: "allow-hidden-tabs"
      });
      const run = await getRefreshRun();
      return { providers, cancelled: run?.state === "cancelled" };
    },
    "providers:refreshFailed": () => refreshFailedProvidersExclusive({
      trigger: "manual-retry",
      tabPolicy: "allow-hidden-tabs"
    }),
    "providers:refreshStatus": async () => ({ refresh: await getRefreshRun() }),
    "providers:cancelRefresh": () => ({ cancelled: cancelRefreshBatch() }),
    "providers:refreshChannels": () => refreshChannelProvidersExclusive({
      trigger: "manual-channels",
      tabPolicy: "allow-hidden-tabs"
    }),
    "providers:refreshFailedChannels": () => refreshFailedChannelProvidersExclusive({
      trigger: "manual-channels-retry",
      tabPolicy: "allow-hidden-tabs"
    }),
    "settings:get": async () => ({ settings: await getExtensionSettings() }),
    "settings:save": async (message) => {
      const settings = await saveExtensionSettings(message.settings || {});
      const alarm = await syncAutoRefreshAlarm(settings);
      // Apply badge visibility immediately; the toggle must not wait for a refresh.
      await syncBadgeFromStorage();
      return { settings, alarm };
    },
    "config:get": async () => ({ configs: await getProviderConfigs() }),
    "localSync:getAuthSessions": async () => ({
      sessions: await collectLocalSyncAuthSessions(await getMonitoredConfigs())
    }),
    "config:save": async (message) => {
      const configs = await mutateConfigs(() => saveProviderConfigs(message.configs || []));
      await syncVisitObserver();
      await syncBadgeFromStorage();
      return { configs };
    },
    "config:saveProvider": async (message) => {
      const provider = await mutateConfigs(() => saveProviderConfig(message.provider));
      await syncVisitObserver();
      await syncBadgeFromStorage();
      return { provider };
    },
    "config:importProvider": async (message) => {
      const provider = await mutateConfigs(() => importProviderConfig(message.provider));
      await syncVisitObserver();
      await syncBadgeFromStorage();
      return { provider };
    },
    "config:importProviders": async (message) => {
      const providers = await mutateConfigs(() => importProviderConfigs(message.providers, {
        mode: message.mode,
        allowBuiltins: message.allowBuiltins === true
      }));
      await syncVisitObserver();
      await syncBadgeFromStorage();
      return { providers, summary: providers.summary };
    },
    "config:deleteProvider": async (message) => {
      const configs = await mutateConfigs(() => deleteProviderConfig(message.providerId));
      await clearProviderSessionHints(message.providerId);
      await syncVisitObserver();
      await syncBadgeFromStorage();
      return { configs };
    },
    "config:exportProvider": async (message) => ({
      provider: await exportProviderConfig(message.providerId)
    }),
    "providers:test": async (message) => ({
      provider: await testProvider(message.provider || message.providerId)
    }),
    "providers:addCurrentPage": (message) => addDetectedProvider(message.page || {}),
    "provider:pageObserved": async (message, sender) => {
      const pageUrl = observedPageUrl(message, sender);
      if (!pageUrl) throw new Error("invalid observed provider page");
      return { providers: await refreshObservedProviders(pageUrl) };
    },
    "secret:setDeepSeekKey": async (message) => {
      if (message.value) await setSecret("deepseekApiKey", message.value);
      return { ok: true };
    },
    "secret:clearDeepSeekKey": async () => {
      await deleteSecret("deepseekApiKey");
      return { ok: true };
    }
  };
}

