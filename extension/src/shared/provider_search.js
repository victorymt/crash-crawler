export function providerSearchTerms(query) {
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

export function matchesProviderSearch(provider, query) {
  const terms = providerSearchTerms(query);
  if (!terms.length) return true;
  const text = providerSearchText(provider);
  return terms.every((term) => text.includes(term));
}

export function filterProvidersBySearch(providers, query) {
  return providers.filter((provider) => matchesProviderSearch(provider, query));
}
