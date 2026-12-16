import { linksForConfig } from "./config.js";
import {
  PROVIDER_CAPABILITIES,
  providerSupportsCapability
} from "./provider_definitions.js";
import { classifyCollectionError, sanitizeDiagnosticMessage } from "../providers/runtime.js";

export function nowIso() {
  return new Date().toISOString();
}

export function balanceMetric(key, label, value, currency = null) {
  return {
    key,
    label,
    value: value == null ? "" : String(value),
    currency
  };
}

export function textMetric(key, label, value) {
  return {
    key,
    label,
    value: value || "",
    unit: null,
    percent: null,
    resetIn: null
  };
}

export function usageMetric(key, label, percent, value, resetIn = null) {
  return {
    key,
    label,
    percent,
    value,
    unit: "%",
    resetIn
  };
}

export function recommendationFromUsage(usage) {
  const highest = usage.reduce((max, item) => {
    return Number.isInteger(item.percent) ? Math.max(max, item.percent) : max;
  }, 0);
  if (highest >= 100) return "recharge";
  if (highest >= 80) return "watch";
  return "ok";
}

export function recommendationFromBalances(balances, isAvailable = true) {
  if (isAvailable === false) return "recharge";
  const totals = balances
    .filter((item) => ["total_balance", "balance"].includes(item.key))
    .map((item) => String(item.value || ""))
    .filter((value) => /^-?\d+(?:\.\d+)?$/.test(value))
    .map(Number);
  if (!totals.length) return "watch";
  const max = Math.max(...totals);
  if (max <= 0) return "recharge";
  if (max < 5) return "watch";
  return "ok";
}

// Older installs may have reused an ID. The first link records the configured
// destination even when collection followed redirects to another page.
export function snapshotForConfig(config, snapshot) {
  if (!snapshot || (snapshot.type && snapshot.type !== config.type)) return undefined;
  const target = snapshot.links?.[0]?.url || snapshot.url;
  return target && target !== config.targetUrl ? undefined : snapshot;
}

export function blankSnapshot(config, status = "idle", error = null) {
  return {
    id: config.id,
    name: config.name,
    type: config.type,
    status,
    url: config.targetUrl,
    updatedAt: null,
    checkedAt: null,
    subscribed: null,
    balances: [],
    usage: [],
    metrics: [],
    channels: [],
    channelCheckedAt: null,
    channelsStale: false,
    channelError: null,
    links: linksForConfig(config),
    recommendation: ["error", "unconfigured", "needs_login", "needs_visit"].includes(status) ? "watch" : "ok",
    error
  };
}

// Only scheduled checks consume a retry. A visit or a manual check can always
// recover the site, but a failed one must not restart its timer or clear a pause.
function retryState(config, snapshot) {
  if (!snapshot || snapshot.status === "ok" ||
      (snapshot.type && snapshot.type !== config.type) ||
      (snapshot.url && snapshot.url !== config.targetUrl)) return null;
  // Includes login failures saved by versions without retry metadata.
  if (snapshotHealth(snapshot).group === "login") return { waitingForLogin: true };
  return snapshot.autoRetry || null;
}

export function autoRefreshPlan(config, snapshot, minutes) {
  const retry = retryState(config, snapshot);
  if (retry?.waitingForLogin) return { waitingForLogin: true };
  if (!minutes || !Number.isFinite(retry?.at) || !Number.isInteger(retry.failures)) return {};
  const delayMinutes = Math.min(24 * 60, minutes * 2 ** retry.failures);
  return { retryAt: retry.at + delayMinutes * 60_000 };
}

export function errorSnapshot(config, previous, error, context = {}) {
  const staleMetrics = previous?.metrics || [];
  const staleBalances = previous?.balances || [];
  const staleUsage = previous?.usage || [];
  const hasStaleData = Boolean(staleMetrics.length || staleBalances.length || staleUsage.length);
  const errorCode = classifyCollectionError(error);
  let autoRetry = retryState(config, previous);
  if (errorCode === "NOT_LOGGED_IN") {
    autoRetry = { waitingForLogin: true };
  } else if (context.trigger === "auto" && !autoRetry?.waitingForLogin) {
    autoRetry = {
      failures: (autoRetry?.failures || 0) + 1,
      at: context.autoStartedAt ?? Date.now()
    };
  }
  const authStatus = {
    ACCOUNT_MISMATCH: "account_mismatch",
    NOT_LOGGED_IN: "login_required",
    PERMISSION_REQUIRED: "permission_required",
    NEEDS_VISIT: "browser_unavailable",
    TAB_CLOSED: "browser_unavailable"
  }[errorCode] || null;
  const previousRaw = previous?.raw && typeof previous.raw === "object" ? previous.raw : {};
  const raw = {
    ...previousRaw,
    ...(authStatus && providerSupportsCapability(
      config.type,
      PROVIDER_CAPABILITIES.LOCAL_SYNC_AUTH
    ) ? {
      auth: {
        ...(previousRaw.auth && typeof previousRaw.auth === "object" ? previousRaw.auth : {}),
        status: authStatus
      }
    } : {}),
    ...(error?.collection ? { collection: error.collection } : {})
  };
  return {
    id: config.id,
    name: config.name,
    type: config.type,
    status: errorCode === "NOT_LOGGED_IN"
      ? "needs_login"
      : hasStaleData
        ? "stale"
        : errorCode === "NEEDS_VISIT"
          ? "needs_visit"
          : "error",
    url: config.targetUrl,
    updatedAt: previous?.updatedAt || null,
    checkedAt: nowIso(),
    subscribed: previous?.subscribed ?? null,
    balances: staleBalances,
    usage: staleUsage,
    metrics: staleMetrics,
    channels: previous?.channels || [],
    channelCheckedAt: previous?.channelCheckedAt || null,
    channelsStale: Boolean(previous?.channels?.length),
    channelError: previous?.channelError || null,
    links: previous?.links || linksForConfig(config),
    recommendation: previous?.recommendation || "watch",
    error: sanitizeDiagnosticMessage(error?.message || error),
    errorCode,
    ...(autoRetry ? { autoRetry } : {}),
    ...(Object.keys(raw).length ? { raw } : {})
  };
}

export function preservePreviousChannels(snapshot, previous) {
  if (snapshot?.channels !== null) return snapshot;
  if (!Array.isArray(previous?.channels)) {
    return { ...snapshot, channels: [], channelsStale: false };
  }
  return {
    ...snapshot,
    channels: previous.channels,
    channelCheckedAt: previous.channelCheckedAt || null,
    channelsStale: true
  };
}

const failureLabels = {
  ACCOUNT_MISMATCH: "账号不匹配",
  PERMISSION_REQUIRED: "需授权",
  ACCESS_DENIED: "访问受限",
  NETWORK_ERROR: "网络异常",
  TIMEOUT: "检查超时",
  API_REJECTED: "接口拒绝请求",
  TAB_CLOSED: "页面已关闭",
  SCHEMA_MISMATCH: "未识别数据"
};

// A stale snapshot still has a specific reason for the failed check.
export function snapshotHealth(snapshot = {}) {
  const { status, errorCode } = snapshot;
  if (status === "ok") return { group: "ok", label: "正常" };
  if (errorCode === "NOT_LOGGED_IN" || status === "needs_login") return { group: "login", label: "需要登录" };
  if (errorCode === "NEEDS_VISIT" || status === "needs_visit") return { group: "visit", label: "待访问" };
  if (status === "idle" || !status) return { group: "idle", label: "未检查" };
  const fallback = status === "unconfigured" ? "未配置" : "检查失败";
  return { group: "error", label: failureLabels[errorCode] || fallback };
}

export function snapshotNeedsRetry(snapshot, { channelsOnly = false } = {}) {
  if (!snapshot || typeof snapshot !== "object") return false;
  if (channelsOnly && !providerSupportsCapability(
    snapshot.type,
    PROVIDER_CAPABILITIES.CHANNELS
  )) return false;
  if (["error", "stale", "needs_login", "needs_visit"].includes(snapshot.status)) return true;
  return channelsOnly && (Boolean(snapshot.channelError) || snapshot.channelsStale === true);
}

/** Derive toolbar badge from the latest snapshots. */
export function badgeFromSnapshots(snapshots) {
  const list = Array.isArray(snapshots)
    ? snapshots.filter(Boolean)
    : Object.values(snapshots || {}).filter(Boolean);
  let errors = 0;
  let recharge = 0;
  let watch = 0;
  for (const snapshot of list) {
    if (["error", "stale", "unconfigured", "needs_login"].includes(snapshot.status)) {
      errors += 1;
    } else if (snapshot.recommendation === "recharge") {
      recharge += 1;
    } else if (snapshot.recommendation === "watch") {
      watch += 1;
    }
  }
  if (errors) {
    return {
      text: String(Math.min(errors, 99)),
      color: "#c2410c",
      title: `Provider Usage Hub · ${errors} 个异常`
    };
  }
  if (recharge) {
    return {
      text: String(Math.min(recharge, 99)),
      color: "#d97706",
      title: `Provider Usage Hub · ${recharge} 个建议充值`
    };
  }
  if (watch) {
    return {
      text: String(Math.min(watch, 99)),
      color: "#ca8a04",
      title: `Provider Usage Hub · ${watch} 个需要关注`
    };
  }
  return {
    text: "",
    color: "#16803c",
    title: "Provider Usage Hub"
  };
}
