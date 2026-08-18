"""HTTP API route handlers used by :mod:`server`.

Functions here deliberately depend on the handler protocol (``read_json``,
``send_json``, and manager/store attributes) instead of the concrete HTTP
handler. This keeps transport concerns in ``server.py`` while making route
behavior independently testable.
"""

from __future__ import annotations

import secrets
from http import HTTPStatus
from urllib.parse import unquote, urlparse

from provider_auth import (
    AUTH_SOURCE_LOCAL_SYNC,
    normalize_provider_auth_origin,
    normalize_provider_auth_session,
    provider_auth_session_is_stale,
)
from provider_definitions import PROVIDER_CAPABILITY_LOCAL_SYNC_AUTH, provider_supports_capability
from providers import (
    ProviderError,
    load_provider_auth_session,
    provider_auth_origin,
    provider_auth_session_lock,
    save_provider_auth_session,
    set_local_secret,
    sync_browseros_auth_sessions,
)
from web_store import providers_from_import_document


def handle_refresh_route(handler, path: str) -> bool:
    jobs = handler.channel_refresh_jobs if path.startswith("/api/refresh-channels") else handler.refresh_jobs
    if path not in {
        "/api/refresh",
        "/api/refresh/cancel",
        "/api/refresh/retry",
        "/api/refresh-channels",
        "/api/refresh-channels/cancel",
        "/api/refresh-channels/retry",
    }:
        return False
    try:
        if path.endswith("/cancel"):
            refresh, changed = jobs.cancel()
            key = "cancelled"
        elif path.endswith("/retry"):
            refresh, changed = jobs.retry_failed()
            key = "started"
        else:
            refresh, changed = jobs.start(source="manual")
            key = "started"
        payload = {"refresh": refresh, key: changed}
        status = HTTPStatus.ACCEPTED if key == "started" and changed else HTTPStatus.OK
        handler.send_json(payload, status)
    except Exception as exc:
        handler.send_api_error(exc)
    return True


def handle_local_sync_route(handler, path: str, revision_fn, token_secret: str) -> bool:
    if path == "/api/local-sync/token":
        try:
            if handler.headers.get("X-Local-Sync-Rotate") != "1":
                raise handler.sync_auth_error("token rotation requires explicit confirmation")
            token = secrets.token_urlsafe(32)
            set_local_secret(token_secret, token)
            configs, _ = handler.store.snapshot()
            handler.send_json({"token": token, "revision": revision_fn(configs)})
        except Exception as exc:
            handler.send_api_error(exc)
        return True
    if path in {"/api/local-sync/preview", "/api/local-sync/apply"}:
        try:
            handler.require_sync_token()
            payload = handler.read_json()
            document = payload.get("document", payload.get("config"))
            providers = providers_from_import_document(document)
            mode = str(payload.get("importMode") or payload.get("mode") or "merge")
            configs, _ = handler.store.snapshot()
            current_revision = revision_fn(configs)
            if path.endswith("/apply"):
                expected = str(payload.get("expectedRevision") or "")
                if not expected or expected != current_revision:
                    raise handler.sync_revision_conflict(
                        f"configuration changed; expected {expected or 'missing'}, current {current_revision}"
                    )
                next_configs, summary = handler.store.import_configs(providers, mode=mode)
                handler.apply_configs(next_configs)
                handler.send_json({
                    "ok": True,
                    "revision": revision_fn(next_configs),
                    "summary": summary,
                    "providers": [config.to_portable_dict() for config in next_configs],
                })
            else:
                next_configs, summary = handler.store.preview_import(providers, mode=mode)
                handler.send_json({
                    "revision": current_revision,
                    "summary": summary,
                    "nextRevision": revision_fn(next_configs),
                })
        except Exception as exc:
            handler.send_api_error(exc)
        return True
    if path == "/api/local-sync/auth":
        try:
            handler.require_sync_token()
            payload = handler.read_json()
            sessions = payload.get("sessions", [])
            if not isinstance(sessions, list) or len(sessions) > 100:
                raise ValueError("sessions must be an array with at most 100 items")
            configs, _ = handler.store.snapshot()
            configs_by_id = {config.id: config for config in configs}
            synced, stale = [], []
            for item in sessions:
                if not isinstance(item, dict):
                    raise ValueError("auth session must be an object")
                provider_id = str(item.get("providerId") or "").strip()
                config = configs_by_id.get(provider_id)
                if not config or not provider_supports_capability(
                    config.type, PROVIDER_CAPABILITY_LOCAL_SYNC_AUTH
                ):
                    raise ValueError(f"unsupported auth session provider: {provider_id}")
                supplied = urlparse(str(item.get("origin") or ""))
                expected_origin = provider_auth_origin(config)
                supplied_origin = normalize_provider_auth_origin(str(item.get("origin") or ""))
                if (
                    not supplied_origin
                    or supplied.username is not None
                    or supplied.password is not None
                    or supplied_origin != expected_origin
                ):
                    raise ValueError(f"auth session origin does not match Provider {provider_id}")
                auth_token = str(item.get("authToken") or "").strip()
                refresh_token = str(item.get("refreshToken") or "").strip()
                expires_at = str(item.get("expiresAt") or "").strip()
                if not auth_token and not refresh_token:
                    continue
                if len(auth_token) > 8192 or len(refresh_token) > 8192 or len(expires_at) > 128:
                    raise ValueError(f"auth session is too large for Provider {provider_id}")
                user_id = str(item.get("userId") or "").strip()
                username = str(item.get("username") or "").strip()
                if len(user_id) > 256 or len(username) > 256:
                    raise ValueError(f"auth identity is too large for Provider {provider_id}")
                incoming = normalize_provider_auth_session({
                    **item,
                    "providerId": provider_id,
                    "origin": expected_origin,
                    "userId": user_id,
                    "username": username,
                    "authToken": auth_token,
                    "refreshToken": refresh_token,
                    "expiresAt": expires_at,
                    "source": AUTH_SOURCE_LOCAL_SYNC,
                    "updatedAt": item.get("updatedAt") or handler.utc_now(),
                })
                with provider_auth_session_lock(provider_id):
                    current = load_provider_auth_session(config)
                    if provider_auth_session_is_stale(current, incoming):
                        stale.append(provider_id)
                        continue
                    save_provider_auth_session(config, incoming)
                synced.append(provider_id)
            handler.send_json({
                "ok": True,
                "synced": len(synced),
                "stale": len(stale),
                "providers": synced,
                "staleProviders": stale,
            })
        except Exception as exc:
            handler.send_api_error(exc)
        return True
    if path == "/api/sync-auth":
        try:
            configs, _ = handler.store.snapshot()
            handler.send_json({
                "ok": True,
                "mode": "live_browseros",
                "authSessions": sync_browseros_auth_sessions(configs),
            })
        except ProviderError as exc:
            handler.send_json({"ok": False, "error": str(exc)}, HTTPStatus.BAD_REQUEST)
        except Exception as exc:
            handler.send_json({"ok": False, "error": str(exc)}, HTTPStatus.INTERNAL_SERVER_ERROR)
        return True
    return False


def handle_config_route(handler, path: str) -> bool:
    try:
        if path == "/api/config/provider":
            provider = handler.store.upsert(handler.read_json().get("provider"))
            configs, _ = handler.store.snapshot()
            handler.apply_configs(configs)
            handler.send_json({"provider": handler.public_configs([provider])[0], "configs": handler.public_configs(configs)})
            return True
        if path == "/api/config/providers":
            payload = handler.read_json_value()
            providers = providers_from_import_document(payload)
            mode = "replace"
            if isinstance(payload, dict) and isinstance(payload.get("providers"), list):
                mode = str(payload.get("importMode", payload.get("mode")) or "replace")
            configs, summary = handler.store.import_configs(providers, mode=mode)
            handler.send_json({"configs": handler.apply_configs(configs), "summary": summary})
            return True
        if path == "/api/config/settings":
            settings = handler.store.save_settings(handler.read_json().get("settings"))
            if handler.scheduler:
                handler.scheduler.configure(settings["auto_refresh_minutes"])
            handler.send_json({"settings": settings})
            return True
        if path == "/api/secrets/deepseek":
            value = str(handler.read_json().get("value") or "").strip()
            if not value:
                raise ValueError("DeepSeek API key cannot be empty")
            set_local_secret("deepseek_api_key", value)
            handler.send_json({"ok": True})
            return True
        prefix, suffix = "/api/providers/", "/refresh"
        if path.startswith(prefix) and path.endswith(suffix):
            provider_id = unquote(path[len(prefix) : -len(suffix)].strip("/"))
            handler.send_json({"provider": handler.manager.refresh(provider_id)})
            return True
    except Exception as exc:
        handler.send_api_error(exc)
        return True
    return False
