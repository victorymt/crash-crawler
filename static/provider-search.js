(function exposeProviderSearch(scope) {
  function searchTerms(query) {
    return String(query ?? "")
      .normalize("NFKC")
      .toLocaleLowerCase()
      .trim()
      .split(/\s+/)
      .filter(Boolean);
  }

  function providerSearchText(provider) {
    return [
      provider?.name,
      provider?.note,
      provider?.id,
      provider?.group || "未分组",
      provider?.type,
      provider?.target_url,
      provider?.targetUrl
    ].map((value) => String(value ?? "").normalize("NFKC").toLocaleLowerCase()).join("\n");
  }

  function matchesProvider(provider, query) {
    const terms = searchTerms(query);
    if (!terms.length) return true;
    const text = providerSearchText(provider);
    return terms.every((term) => text.includes(term));
  }

  function filterProviders(providers, query) {
    return providers.filter((provider) => matchesProvider(provider, query));
  }

  scope.providerSearch = Object.freeze({ filterProviders, matchesProvider, searchTerms });
})(globalThis);
