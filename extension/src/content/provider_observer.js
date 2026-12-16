(() => {
  const MIN_REPORT_INTERVAL_MS = 15_000;
  const MUTATION_DEBOUNCE_MS = 1_000;
  let lastReportedAt = -Infinity;
  let timer = null;

  function report() {
    timer = null;
    if (document.hidden) return;
    lastReportedAt = Date.now();
    try {
      const pending = chrome.runtime.sendMessage({
        type: "provider:pageObserved",
        url: location.href
      });
      pending?.catch?.(() => undefined);
    } catch {
      // The extension may be reloading or shutting down.
    }
  }

  function schedule() {
    if (timer != null || document.hidden) return;
    const remaining = MIN_REPORT_INTERVAL_MS - (Date.now() - lastReportedAt);
    timer = setTimeout(report, Math.max(MUTATION_DEBOUNCE_MS, remaining));
  }

  schedule();
  addEventListener("pageshow", schedule);
  addEventListener("popstate", schedule);
  addEventListener("hashchange", schedule);
  // SPA login redirects via pushState/replaceState need not fire popstate
  // or produce a quiet period between live dashboard updates.
  globalThis.navigation?.addEventListener("navigatesuccess", schedule);
  document.addEventListener("visibilitychange", schedule);
  if (document.documentElement && globalThis.MutationObserver) {
    // Live counters can mutate indefinitely. Report once per burst and again
    // after quiet, while route changes always start an independent check.
    let quietTimer = null;
    let lastMutationAt = -Infinity;
    new MutationObserver(() => {
      lastMutationAt = Date.now();
      if (quietTimer == null) schedule();
      else clearTimeout(quietTimer);
      quietTimer = setTimeout(() => {
        quietTimer = null;
        if (lastMutationAt > lastReportedAt) schedule();
      }, MUTATION_DEBOUNCE_MS);
    }).observe(document.documentElement, {
      childList: true,
      subtree: true
    });
  }
})();
