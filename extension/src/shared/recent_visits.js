export function visitOrigin(value) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) ? url.origin : "";
  } catch {
    return "";
  }
}

export function configsForVisit(configs, pageUrl) {
  const origin = visitOrigin(pageUrl);
  if (!origin) return [];
  return configs.filter((config) => config.enabled && [
    config.targetUrl,
    ...(config.secondaryUrls || []).map((page) => page.url)
  ].some((url) => visitOrigin(url) === origin));
}

export function normalizeRecentVisits(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([, time]) => (
    Number.isSafeInteger(time) && time > 0 && time <= 8.64e15
  )));
}

export function recentProviderConfigs(configs, visits) {
  const valid = normalizeRecentVisits(visits);
  return configs.filter((config) => config.enabled && Object.hasOwn(valid, config.id))
    .sort((left, right) => valid[right.id] - valid[left.id]);
}
