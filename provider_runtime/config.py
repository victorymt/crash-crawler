"""Portable Provider configuration model used by local runtime paths."""

from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Any

from provider_definitions import default_provider_mode


PROVIDER_SCHEMA_VERSION = 5
MAX_PROVIDER_NOTE_LENGTH = 1000


def normalize_parser_rules(raw_rules: Any) -> dict[str, Any] | None:
    if not isinstance(raw_rules, dict):
        return None
    normalized = dict(raw_rules)
    normalized["loginHints"] = [
        str(item) for item in raw_rules.get("loginHints", []) if item
    ] if isinstance(raw_rules.get("loginHints", []), list) else []
    normalized["readySelector"] = str(raw_rules.get("readySelector") or "")
    for key, prefix in (
        ("balances", "balance"),
        ("quotas", "quota"),
        ("textMetrics", "text"),
    ):
        source = raw_rules.get(key, [])
        normalized[key] = [
            {
                **item,
                "id": str(item.get("id") or f"{prefix}-{index + 1}"),
                "pageId": str(item.get("pageId") or "main"),
            }
            for index, item in enumerate(source)
            if isinstance(item, dict)
        ] if isinstance(source, list) else []
    return normalized


@dataclass(frozen=True)
class ProviderConfig:
    id: str
    name: str
    type: str
    target_url: str
    enabled: bool = True
    refresh_on_visit: bool = False
    cookie_cache: str | None = None
    api_key_env: str | None = None
    secondary_urls: list[dict[str, str]] | None = None
    mode: str = "page"
    group: str = ""
    recharge_ratio: float = 1.0
    parser_rules: dict[str, Any] | None = None
    quota_per_unit: float = 500000.0
    note: str = ""

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "ProviderConfig":
        if not isinstance(data, dict):
            raise ValueError("Provider config must be an object")
        provider_id = str(data.get("id") or "").strip()
        provider_type = str(data.get("type") or "").strip()
        target_url = str(data.get("target_url") or data.get("targetUrl") or "").strip()
        if not provider_id:
            raise ValueError("Provider id is required")
        if not provider_type:
            raise ValueError(f"Provider {provider_id} type is required")
        if not target_url:
            raise ValueError(f"Provider {provider_id} target URL is required")
        raw_note = data.get("note", "")
        if raw_note is None:
            raw_note = ""
        if not isinstance(raw_note, str):
            raise ValueError(f"Provider {provider_id} note must be a string")
        note = raw_note.replace("\r\n", "\n").replace("\r", "\n").strip()
        if len(note) > MAX_PROVIDER_NOTE_LENGTH:
            raise ValueError(
                f"Provider {provider_id} note must be at most {MAX_PROVIDER_NOTE_LENGTH} characters"
            )
        cookie_cache = data.get("cookie_cache", data.get("cookieCache"))
        secondary_urls = []
        raw_secondary_urls = data.get("secondary_urls", data.get("secondaryUrls", []))
        if not isinstance(raw_secondary_urls, list):
            raise ValueError(f"Provider {provider_id} secondary URLs must be an array")
        for index, item in enumerate(raw_secondary_urls):
            if isinstance(item, str):
                secondary_urls.append({"id": f"page-{index + 1}", "label": "打开详情页", "url": item})
            elif isinstance(item, dict) and item.get("url"):
                secondary_urls.append({
                    "id": str(item.get("id") or f"page-{index + 1}"),
                    "label": str(item.get("label") or "打开详情页"),
                    "url": str(item["url"]),
                })
        return cls(
            id=provider_id,
            name=str(data.get("name") or provider_id),
            type=provider_type,
            target_url=target_url,
            note=note,
            enabled=bool(data.get("enabled", True)),
            refresh_on_visit=(data.get("refresh_on_visit", data.get("refreshOnVisit")) is True),
            cookie_cache=os.path.expanduser(str(cookie_cache)) if cookie_cache else None,
            api_key_env=str(data.get("api_key_env", data.get("apiKeyEnv"))) if data.get("api_key_env", data.get("apiKeyEnv")) else None,
            secondary_urls=secondary_urls,
            mode=str(data.get("mode") or default_provider_mode(provider_type)),
            group=str(data.get("group") or "").strip(),
            recharge_ratio=float(data.get("recharge_ratio", data.get("rechargeRatio", 1)) or 1),
            parser_rules=normalize_parser_rules(data.get("parser_rules", data.get("parserRules"))),
            quota_per_unit=float(data.get("quota_per_unit", data.get("quotaPerUnit", 500000)) or 500000),
        )

    def to_dict(self) -> dict[str, Any]:
        data: dict[str, Any] = {
            "id": self.id,
            "name": self.name,
            "type": self.type,
            "target_url": self.target_url,
            "note": self.note,
            "enabled": self.enabled,
            "refresh_on_visit": self.refresh_on_visit,
            "mode": self.mode,
            "group": self.group,
            "recharge_ratio": self.recharge_ratio,
        }
        if self.cookie_cache:
            data["cookie_cache"] = self.cookie_cache
        if self.api_key_env:
            data["api_key_env"] = self.api_key_env
        if self.secondary_urls:
            data["secondary_urls"] = self.secondary_urls
        if self.parser_rules:
            data["parser_rules"] = self.parser_rules
        if self.type == "newapi" or self.quota_per_unit != 500000:
            data["quota_per_unit"] = self.quota_per_unit
        return data

    def to_portable_dict(self) -> dict[str, Any]:
        data: dict[str, Any] = {
            "schemaVersion": PROVIDER_SCHEMA_VERSION,
            "id": self.id,
            "name": self.name,
            "note": self.note,
            "group": self.group,
            "type": self.type,
            "targetUrl": self.target_url,
            "rechargeRatio": self.recharge_ratio,
            "enabled": self.enabled,
            "refreshOnVisit": self.refresh_on_visit,
            "secondaryUrls": self.secondary_urls or [],
            "mode": self.mode,
        }
        if self.parser_rules is not None:
            data["parserRules"] = self.parser_rules
        if self.type == "newapi" or self.quota_per_unit != 500000:
            data["quotaPerUnit"] = self.quota_per_unit
        return data
