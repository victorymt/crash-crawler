#!/usr/bin/env python3
"""Local provider console dashboard."""

from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import mimetypes
import os
import secrets
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

from channels import available_channel_models, available_channel_providers, list_channels, summarize_channel_refresh
from provider_definitions import provider_definition_documents
from providers import (
    PROVIDER_SCHEMA_VERSION,
    ProviderError,
    ProviderManager,
    RefreshBusyError,
    delete_local_secret,
    links_for_config,
    load_local_secret,
    load_provider_auth_session,
    provider_auth_origin,
    provider_auth_session_lock,
    save_provider_auth_session,
    set_local_secret,
    sync_browseros_auth_sessions,
)
from provider_auth import (
    AUTH_SOURCE_LOCAL_SYNC,
    normalize_provider_auth_origin,
    normalize_provider_auth_session,
    provider_auth_session_is_stale,
)
from web_store import ConfigStore
from server_runtime import (
    CHANNEL_REFRESH_JOB_FILE,
    REFRESH_JOB_FILE,
    AutoRefreshScheduler,
    RefreshJobManager,
    utc_now,
)
from server_routes import handle_config_route, handle_local_sync_route, handle_refresh_route
import server_routes

ROOT = Path(__file__).resolve().parent
STATIC_DIR = ROOT / "static"
DEFAULT_PORT = 19765
LOCAL_SYNC_TOKEN_SECRET = "local_sync_token"


def json_bytes(data: object) -> bytes:
    return json.dumps(data, ensure_ascii=False, indent=2).encode("utf-8")


def public_configs(configs, enabled_only: bool = False) -> list[dict[str, object]]:
    return [
        {
            **config.to_dict(),
            "links": links_for_config(config),
        }
        for config in configs
        if config.enabled or not enabled_only
    ]


def config_revision(configs) -> str:
    payload = [config.to_portable_dict() for config in configs]
    encoded = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()[:16]


def get_or_create_local_sync_token() -> str:
    token = load_local_secret(LOCAL_SYNC_TOKEN_SECRET)
    if token:
        return token
    token = secrets.token_urlsafe(32)
    set_local_secret(LOCAL_SYNC_TOKEN_SECRET, token)
    return token


class SyncAuthError(ProviderError):
    pass


class HostValidationError(ProviderError):
    pass


class SyncRevisionConflict(ProviderError):
    pass


class DashboardHandler(BaseHTTPRequestHandler):
    store = ConfigStore()
    manager = ProviderManager(configs=store.snapshot()[0])
    refresh_jobs = RefreshJobManager(manager)
    channel_refresh_jobs = RefreshJobManager(
        manager, job_file=CHANNEL_REFRESH_JOB_FILE, operation="channels"
    )
    scheduler: AutoRefreshScheduler | None = None
    sync_auth_error = SyncAuthError
    sync_revision_conflict = SyncRevisionConflict
    utc_now = staticmethod(utc_now)
    public_configs = staticmethod(public_configs)

    def log_message(self, fmt: str, *args: object) -> None:
        print(f"[server] {self.address_string()} - {fmt % args}")

    def send_bytes(
        self,
        content: bytes,
        content_type: str,
        status: HTTPStatus = HTTPStatus.OK,
    ) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(content)

    def send_json(self, data: object, status: HTTPStatus = HTTPStatus.OK) -> None:
        self.send_bytes(json_bytes(data), "application/json; charset=utf-8", status)

    def read_json(self, max_bytes: int = 1024 * 1024) -> dict:
        data = self.read_json_value(max_bytes)
        if not isinstance(data, dict):
            raise ValueError("request body must be a JSON object")
        return data

    def read_json_value(self, max_bytes: int = 1024 * 1024):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError as exc:
            raise ValueError("invalid Content-Length") from exc
        if length <= 0 or length > max_bytes:
            raise ValueError("request body must be between 1 byte and 1 MiB")
        data = json.loads(self.rfile.read(length).decode("utf-8"))
        return data

    def send_api_error(self, exc: Exception) -> None:
        payload = {"error": str(exc)}
        error_code = str(getattr(exc, "code", "") or "").strip()
        if error_code:
            payload["code"] = error_code
        if isinstance(exc, HostValidationError):
            self.send_json(payload, HTTPStatus.FORBIDDEN)
        elif isinstance(exc, SyncAuthError):
            self.send_json(payload, HTTPStatus.UNAUTHORIZED)
        elif isinstance(exc, SyncRevisionConflict):
            self.send_json(payload, HTTPStatus.CONFLICT)
        elif isinstance(exc, RefreshBusyError):
            self.send_json(payload, HTTPStatus.CONFLICT)
        elif isinstance(exc, KeyError):
            self.send_json(payload, HTTPStatus.NOT_FOUND)
        elif isinstance(exc, (ValueError, ProviderError, json.JSONDecodeError)):
            self.send_json(payload, HTTPStatus.BAD_REQUEST)
        else:
            self.send_json(payload, HTTPStatus.INTERNAL_SERVER_ERROR)

    def require_sync_token(self) -> None:
        expected = get_or_create_local_sync_token()
        provided = self.headers.get("X-Provider-Sync-Token") or ""
        if not provided or not hmac.compare_digest(provided, expected):
            raise SyncAuthError("invalid local sync token")

    def require_loopback_host(self) -> None:
        raw_host = str(self.headers.get("Host") or "").strip()
        try:
            parsed = urlparse(f"//{raw_host}")
            hostname = (parsed.hostname or "").lower()
            _ = parsed.port
        except ValueError as exc:
            raise HostValidationError("invalid Host header") from exc
        if (
            not raw_host
            or hostname not in {"127.0.0.1", "localhost", "::1"}
            or parsed.username is not None
            or parsed.password is not None
            or bool(parsed.path or parsed.params or parsed.query or parsed.fragment)
        ):
            raise HostValidationError("Host must be a loopback address")

    def authorize_request(self, mutation: bool = False) -> bool:
        try:
            self.require_loopback_host()
            if mutation:
                self.require_sync_token()
            return True
        except Exception as exc:
            self.send_api_error(exc)
            return False

    def apply_configs(self, configs) -> list[dict[str, object]]:
        self.manager.replace_configs(configs)
        return public_configs(configs)

    def serve_static(self, path: str) -> None:
        relative = path[len("/static/") :] if path.startswith("/static/") else path.lstrip("/")
        aliases = {
            "/": "index.html",
            "/channels": "channels.html",
            "/settings": "settings.html",
        }
        if path in aliases:
            file_path = STATIC_DIR / aliases[path]
        elif path.startswith("/static/"):
            file_path = (STATIC_DIR / relative).resolve()
            static_root = STATIC_DIR.resolve()
            if static_root not in file_path.parents and file_path != static_root:
                self.send_json({"error": "not found"}, HTTPStatus.NOT_FOUND)
                return
        else:
            self.send_json({"error": "not found"}, HTTPStatus.NOT_FOUND)
            return
        if not file_path.is_file():
            self.send_json({"error": "not found"}, HTTPStatus.NOT_FOUND)
            return
        content_type = mimetypes.guess_type(str(file_path))[0] or "application/octet-stream"
        if content_type.startswith("text/") or content_type in {
            "application/javascript",
            "application/json",
        }:
            content_type = f"{content_type}; charset=utf-8"
        self.send_bytes(file_path.read_bytes(), content_type)

    def do_GET(self) -> None:
        if not self.authorize_request():
            return
        parsed = urlparse(self.path)
        path = parsed.path
        if path in {"/", "/channels", "/settings"} or path.startswith("/static/"):
            self.serve_static(path)
            return
        if path == "/api/providers":
            configs, settings = self.store.snapshot()
            self.send_json({
                "providers": self.manager.list_snapshots(),
                "configs": public_configs(configs, enabled_only=True),
                "settings": settings,
            })
            return
        if path == "/api/health":
            self.send_json({
                "ok": True,
                "service": "provider-usage-hub",
                "schemaVersion": PROVIDER_SCHEMA_VERSION,
                "pid": os.getpid(),
            })
            return
        if path == "/api/refresh":
            self.send_json({"refresh": self.refresh_jobs.current()})
            return
        if path == "/api/refresh-channels":
            self.send_json({"refresh": self.channel_refresh_jobs.current()})
            return
        if path == "/api/config":
            configs, settings = self.store.snapshot()
            self.send_json({
                "configs": public_configs(configs),
                "settings": settings,
                "revision": config_revision(configs),
                "has_deepseek_key": bool(load_local_secret("deepseek_api_key")),
                "providerDefinitions": provider_definition_documents(),
            })
            return
        if path == "/api/local-sync/token":
            configs, _ = self.store.snapshot()
            self.send_json({
                "token": get_or_create_local_sync_token(),
                "revision": config_revision(configs),
            })
            return
        if path == "/api/local-sync/config":
            try:
                self.require_sync_token()
                configs, _ = self.store.snapshot()
                self.send_json({
                    "schemaVersion": PROVIDER_SCHEMA_VERSION,
                    "revision": config_revision(configs),
                    "providers": [config.to_portable_dict() for config in configs],
                })
            except Exception as exc:
                self.send_api_error(exc)
            return
        if path == "/api/channels":
            query = parse_qs(parsed.query)
            selected_model = str(query.get("model", [""])[0])
            selected_status = str(query.get("status", [""])[0]).strip()
            rate_mode = str(query.get("rate", ["all"])[0]).strip() or "all"
            provider_id = str(query.get("provider", [""])[0]).strip()
            availability = str(query.get("availability", ["all"])[0]).strip() or "all"
            # Keep the legacy parameter compatible without changing the new default
            # (all channels). Its presence, including an explicit false value,
            # means the caller still expects the old operational/degraded view.
            has_legacy_status_filter = "include_degraded" in query
            include_degraded = str(query.get("include_degraded", [""])[0]).lower() in {"1", "true", "yes"}
            has_new_channel_filter = any(key in query for key in ("status", "rate", "availability", "provider"))
            legacy_available_mode = has_legacy_status_filter and not has_new_channel_filter
            snapshots = self.manager.list_snapshots()
            statuses = [selected_status] if selected_status else (
                (["operational", "degraded"] if include_degraded else ["operational"])
                if has_legacy_status_filter else None
            )
            effective_rate_mode = "known" if legacy_available_mode else rate_mode
            candidates = list_channels(
                snapshots,
                selected_model,
                statuses=statuses,
                rate_mode=effective_rate_mode if effective_rate_mode in {"all", "known", "unknown"} else "all",
                provider_id=provider_id,
                availability_only=availability == "available",
            )
            if legacy_available_mode:
                candidates = [
                    channel for channel in candidates
                    if channel.get("providerStatus") == "ok"
                    and channel.get("channelsStale") is not True
                    and channel.get("balanceAvailable")
                ]
            self.send_json({
                "channels": candidates,
                "models": available_channel_models(snapshots),
                "providers": available_channel_providers(snapshots),
                "summary": summarize_channel_refresh(snapshots),
            })
            return
        if path.startswith("/dumps/"):
            self.serve_dump(path)
            return
        self.send_json({"error": "not found"}, HTTPStatus.NOT_FOUND)

    def do_HEAD(self) -> None:
        if not self.authorize_request():
            return
        path = urlparse(self.path).path
        if path in {"/", "/channels", "/settings"} or path.startswith("/static/"):
            self.send_response(HTTPStatus.OK)
            if path in {"/", "/channels", "/settings"} or path.endswith(".html"):
                self.send_header("Content-Type", "text/html; charset=utf-8")
            elif path.endswith(".css"):
                self.send_header("Content-Type", "text/css; charset=utf-8")
            elif path.endswith(".js"):
                self.send_header("Content-Type", "application/javascript; charset=utf-8")
            self.end_headers()
            return
        if path == "/api/providers":
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.end_headers()
            return
        self.send_response(HTTPStatus.NOT_FOUND)
        self.end_headers()

    def do_POST(self) -> None:
        if not self.authorize_request(mutation=True):
            return
        path = urlparse(self.path).path
        # Keep the legacy ``server`` patch points used by integrations/tests
        # while the route implementations live in ``server_routes``.
        server_routes.load_provider_auth_session = load_provider_auth_session
        server_routes.save_provider_auth_session = save_provider_auth_session
        server_routes.sync_browseros_auth_sessions = sync_browseros_auth_sessions
        if handle_local_sync_route(self, path, config_revision, LOCAL_SYNC_TOKEN_SECRET):
            return
        if handle_refresh_route(self, path):
            return
        if handle_config_route(self, path):
            return
        self.send_json({"error": "not found"}, HTTPStatus.NOT_FOUND)

    def do_DELETE(self) -> None:
        if not self.authorize_request(mutation=True):
            return
        path = urlparse(self.path).path
        if path == "/api/secrets/deepseek":
            delete_local_secret("deepseek_api_key")
            self.send_json({"ok": True})
            return
        prefix = "/api/config/providers/"
        if path.startswith(prefix):
            try:
                provider_id = unquote(path[len(prefix):].strip("/"))
                configs = self.store.delete(provider_id)
                self.send_json({"configs": self.apply_configs(configs)})
            except Exception as exc:
                self.send_api_error(exc)
            return
        self.send_json({"error": "not found"}, HTTPStatus.NOT_FOUND)

    def serve_dump(self, path: str) -> None:
        dump_path = (ROOT / path.lstrip("/")).resolve()
        dump_root = (ROOT / "dumps").resolve()
        if dump_root not in dump_path.parents or not dump_path.exists():
            self.send_json({"error": "not found"}, HTTPStatus.NOT_FOUND)
            return
        content_type = mimetypes.guess_type(str(dump_path))[0] or "text/plain; charset=utf-8"
        self.send_bytes(dump_path.read_bytes(), content_type)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("port", nargs="?", type=int, default=DEFAULT_PORT)
    args = parser.parse_args()

    server = ThreadingHTTPServer(("127.0.0.1", args.port), DashboardHandler)
    scheduler = AutoRefreshScheduler(DashboardHandler.refresh_jobs)
    DashboardHandler.scheduler = scheduler
    scheduler.start(DashboardHandler.store.snapshot()[1]["auto_refresh_minutes"])
    print(f"[server] http://127.0.0.1:{args.port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        scheduler.close()
        server.server_close()


if __name__ == "__main__":
    main()
