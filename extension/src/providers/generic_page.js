// Generic page collection orchestration shared by page-based adapters.

export function selectorRulesForPage(parserRules, pageId) {
  return [
    ...(parserRules.balances || []),
    ...(parserRules.quotas || []),
    ...(parserRules.textMetrics || [])
  ].filter((rule) => (rule.pageId || "main") === pageId)
    .filter((rule) => rule.selector || rule.usedSelector || rule.limitSelector)
    .map((rule) => ({ ...rule }));
}

export function hasSelectorRules(parserRules = {}) {
  return [parserRules.balances, parserRules.quotas, parserRules.textMetrics]
    .some((rules) => (rules || []).some((rule) => rule.selector || rule.usedSelector || rule.limitSelector));
}

export function hasConfiguredParserRules(parserRules = {}) {
  return [parserRules.balances, parserRules.quotas, parserRules.textMetrics]
    .some((rules) => (rules || []).some((rule) => (
      rule.selector || rule.usedSelector || rule.limitSelector || rule.pattern || rule.valuePattern || rule.staticValue != null
    )));
}

export function mergeGenericParsed(left, right) {
  const balances = [...(left.balances || []), ...(right.balances || [])];
  const usage = [...(left.usage || []), ...(right.usage || [])];
  const textMetrics = [...(left.textMetrics || []), ...(right.textMetrics || [])];
  return {
    balances,
    usage,
    textMetrics,
    metrics: [...balances, ...usage, ...textMetrics],
    diagnostics: [...(left.diagnostics || []), ...(right.diagnostics || [])]
  };
}

export async function collectGenericPage(config, context, deps) {
  const {
    defaultWaitOptions,
    createTabSession,
    tokensFromUrl,
    parseGenericPageTokens,
    parseGenericSelectorResults,
    genericPageSnapshot,
    NotLoggedInError
  } = deps;
  const parserRules = config.parserRules || {};
  const loginHints = Array.isArray(parserRules.loginHints) ? parserRules.loginHints : [];
  const waitOptions = {
    ...defaultWaitOptions,
    ...(parserRules.readyPattern ? { readyPattern: parserRules.readyPattern } : {}),
    ...(parserRules.readySelector ? { readySelector: parserRules.readySelector } : {}),
    ...(parserRules.waitOptions || {}),
    loginHints
  };
  const pages = [
    { id: "main", url: config.targetUrl, required: true },
    ...(config.secondaryUrls || []).map((item) => ({ id: item.id, url: item.url, required: false }))
  ];
  const allTokens = [];
  const selectorResults = {};
  let snapshotUrl = config.targetUrl;
  const tabSession = createTabSession(context);
  const afterLoadDelayMs = Number(parserRules.afterLoadDelayMs ?? 0);

  try {
    for (const pageConfig of pages) {
      const pageSelectorRules = selectorRulesForPage(parserRules, pageConfig.id);
      try {
        const page = await tokensFromUrl(
          pageConfig.url,
          loginHints,
          `Current browser is not logged in to ${config.name}`,
          {
            renderFallback: true,
            requirePathMatch: parserRules.requirePathMatch !== false,
            waitOptions,
            selectorRules: pageSelectorRules,
            afterLoadDelayMs,
            collectionContext: context,
            tabSession,
            shouldUseRenderedTokens: (tokens, loadedPage) => {
              if (!pageSelectorRules.length) return !parseGenericPageTokens(tokens, parserRules).metrics.length;
              return !Object.values(loadedPage?.selectorResults || {}).some((result) => {
                return [result.values, result.usedValues, result.limitValues].some((values) => values?.length);
              });
            }
          }
        );
        if (pageConfig.required) snapshotUrl = page.url;
        allTokens.push(...page.tokens);
        Object.assign(selectorResults, page.selectorResults || {});
      } catch (error) {
        if (error instanceof NotLoggedInError || pageConfig.required || pageSelectorRules.length) throw error;
      }
    }
  } finally {
    await tabSession.close();
  }

  const tokenParsed = parseGenericPageTokens(allTokens, parserRules);
  const selectorParsed = parseGenericSelectorResults(selectorResults, parserRules);
  return genericPageSnapshot(config, snapshotUrl, mergeGenericParsed(tokenParsed, selectorParsed));
}
