"""OpenCode token parsing shared by local Provider adapters."""

from __future__ import annotations

import re
from typing import Any

from .errors import ParserNeedsFixtureError


USAGE_TYPES = (
    "滚动用量",
    "每周用量",
    "每月用量",
    "Rolling Usage",
    "Weekly Usage",
    "Monthly Usage",
)
USAGE_LABELS = {
    "滚动用量": "滚动用量",
    "每周用量": "每周用量",
    "每月用量": "每月用量",
    "rolling usage": "滚动用量",
    "weekly usage": "每周用量",
    "monthly usage": "每月用量",
}
SUBSCRIBED_HINTS = ("您已订阅 OpenCode Go", "You are subscribed to OpenCode Go")
RESET_PREFIXES = ("重置于", "Resets in")


def next_non_usage_token(tokens: list[str], start: int) -> tuple[str | None, int]:
    for index in range(start, len(tokens)):
        token = tokens[index].strip()
        if token and token not in USAGE_TYPES:
            return token, index
    return None, start


def usage_label(value: Any) -> str | None:
    normalized = " ".join(str(value or "").strip().split()).casefold()
    return USAGE_LABELS.get(normalized)


def reset_text(value: Any) -> str | None:
    token = str(value or "").strip()
    normalized = token.casefold()
    for prefix in RESET_PREFIXES:
        if normalized.startswith(prefix.casefold()):
            return token[len(prefix) :].strip()
    return None


def parse_legacy(tokens: list[str], url: str) -> dict[str, Any]:
    joined = "\n".join(tokens)
    result = {
        "url": url,
        "subscribed": any(hint in joined for hint in SUBSCRIBED_HINTS),
        "usage": [],
    }
    index = 0
    while index < len(tokens):
        usage_type = usage_label(tokens[index])
        if not usage_type:
            index += 1
            continue
        current: dict[str, Any] = {"type": usage_type, "percent": None, "reset_in": None}
        result["usage"].append(current)
        value, value_index = next_non_usage_token(tokens, index + 1)
        if value is not None:
            if re.fullmatch(r"\d+%", value):
                current["percent"] = value
                index = value_index + 1
            elif re.fullmatch(r"\d+", value):
                suffix, suffix_index = next_non_usage_token(tokens, value_index + 1)
                if suffix == "%":
                    current["percent"] = f"{value}%"
                    index = suffix_index + 1
                else:
                    index = value_index + 1
        for lookahead in range(index, min(index + 6, len(tokens))):
            reset = reset_text(tokens[lookahead])
            if reset is None:
                continue
            if reset:
                current["reset_in"] = reset
                index = lookahead + 1
            else:
                reset_value, reset_index = next_non_usage_token(tokens, lookahead + 1)
                if reset_value is not None:
                    current["reset_in"] = reset_value
                    index = reset_index + 1
            break
    if not result["usage"]:
        raise ParserNeedsFixtureError("usage data was not found in the opencode HTML")
    return result


def parse_balance_tokens(tokens: list[str]) -> list[dict[str, Any]]:
    balances: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    money_re = re.compile(r"([$¥￥])\s*(\d+(?:\.\d+)?)")
    keywords = ("余额", "balance", "Balance", "可用余额", "充值", "credit", "Credit")
    for index, token in enumerate(tokens):
        window = tokens[max(0, index - 2) : min(len(tokens), index + 3)]
        if not any(word in "\n".join(window) for word in keywords):
            continue
        for item in window:
            match = money_re.search(item)
            if not match:
                continue
            symbol, amount = match.groups()
            currency = "USD" if symbol == "$" else "CNY"
            label = token if any(word in token for word in keywords) else "余额"
            key = (label, amount)
            if key in seen:
                continue
            seen.add(key)
            balances.append({
                "key": "balance",
                "label": label,
                "value": amount,
                "currency": currency,
            })
    return balances
