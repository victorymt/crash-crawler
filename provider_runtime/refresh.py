"""Provider refresh orchestration independent from concrete adapters."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import Any, Callable, Protocol

from provider_runtime.config import ProviderConfig


class CancelEvent(Protocol):
    def is_set(self) -> bool: ...


ProgressCallback = Callable[
    [str, ProviderConfig, dict[str, Any] | None], None
]
RefreshCallback = Callable[[ProviderConfig, Any | None], dict[str, Any]]
BrowserSessionFactory = Callable[[], Any]
BrowserPredicate = Callable[[ProviderConfig], bool]


def _cancelled_snapshot(config: ProviderConfig) -> dict[str, Any]:
    return {
        "id": config.id,
        "name": config.name,
        "type": config.type,
        "status": "cancelled",
        "error": "刷新已取消",
    }


def _error_snapshot(config: ProviderConfig, exc: Exception) -> dict[str, Any]:
    return {
        "id": config.id,
        "name": config.name,
        "type": config.type,
        "status": "error",
        "error": str(exc),
    }


def refresh_all_configs(
    configs: list[ProviderConfig],
    *,
    refresh: RefreshCallback,
    browser_session_factory: BrowserSessionFactory,
    uses_browser: BrowserPredicate,
    progress: ProgressCallback | None = None,
    cancel_event: CancelEvent | None = None,
) -> list[dict[str, Any]]:
    """Refresh API configs in parallel and browser configs in one session."""
    results: dict[str, dict[str, Any]] = {}
    browser_configs = [config for config in configs if uses_browser(config)]
    api_configs = [config for config in configs if not uses_browser(config)]

    def refresh_one(
        config: ProviderConfig,
        browser: Any | None = None,
    ) -> dict[str, Any]:
        if cancel_event and cancel_event.is_set():
            snapshot = _cancelled_snapshot(config)
            if progress:
                progress("completed", config, snapshot)
            return snapshot
        if progress:
            progress("started", config, None)
        try:
            snapshot = refresh(config, browser)
        except Exception as exc:
            if progress:
                progress("completed", config, _error_snapshot(config, exc))
            raise
        if progress:
            progress("completed", config, snapshot)
        return snapshot

    max_workers = max(1, len(api_configs))
    with ThreadPoolExecutor(max_workers=max_workers) as pool:
        futures = {pool.submit(refresh_one, config): config for config in api_configs}
        if browser_configs:
            with browser_session_factory() as session:
                for config in browser_configs:
                    results[config.id] = refresh_one(config, session)
        for future in as_completed(futures):
            config = futures[future]
            results[config.id] = future.result()

    return [results[config.id] for config in configs]


def refresh_channel_configs(
    configs: list[ProviderConfig],
    *,
    refresh: RefreshCallback,
    browser_session_factory: BrowserSessionFactory,
    uses_browser: BrowserPredicate,
    progress: ProgressCallback | None = None,
    cancel_event: CancelEvent | None = None,
) -> list[dict[str, Any]]:
    """Refresh channel-capable configs, isolating failures per provider."""
    results: dict[str, dict[str, Any]] = {}
    browser_configs = [config for config in configs if uses_browser(config)]
    api_configs = [config for config in configs if not uses_browser(config)]

    def refresh_group(group: list[ProviderConfig], browser: Any | None) -> None:
        for config in group:
            if cancel_event and cancel_event.is_set():
                snapshot = _cancelled_snapshot(config)
                if progress:
                    progress("completed", config, snapshot)
                results[config.id] = snapshot
                continue
            if progress:
                progress("started", config, None)
            try:
                snapshot = refresh(config, browser)
            except Exception as exc:
                snapshot = _error_snapshot(config, exc)
            if progress:
                progress("completed", config, snapshot)
            results[config.id] = snapshot

    if browser_configs:
        with browser_session_factory() as session:
            refresh_group(browser_configs, session)
    if api_configs:
        refresh_group(api_configs, None)
    return [results[config.id] for config in configs]
