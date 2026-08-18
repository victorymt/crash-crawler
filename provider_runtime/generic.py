"""Rule-driven generic page parser used by custom Provider sources."""

from __future__ import annotations

import re
from typing import Any, Iterator


def balance_metric(key: str, label: str, value: str | int | float | None, currency: str | None = None) -> dict[str, Any]:
    return {"key": key, "label": label, "value": "" if value is None else str(value), "currency": currency}


def normalize_amount(value: str) -> str:
    try:
        return f"{float(value):.2f}"
    except ValueError:
        return value


def text_metric(key: str, label: str, value: str | None) -> dict[str, Any]:
    return {"key": key, "label": label, "value": value or "", "unit": None, "percent": None, "reset_in": None}


def usage_metric(key: str, label: str, percent: int | None, value: str | None, reset_in: str | None = None) -> dict[str, Any]:
    return {"key": key, "label": label, "percent": percent, "value": value, "unit": "%", "reset_in": reset_in}


def rule_regex(rule: dict[str, Any], pattern_key: str = "pattern", flags_key: str = "flags") -> re.Pattern[str] | None:
    pattern = str(rule.get(pattern_key) or "")
    if not pattern:
        return None
    flags_value = str(rule.get(flags_key) or "")
    flags = 0
    for character, option in (("i", re.I), ("m", re.M), ("s", re.S)):
        if character in flags_value:
            flags |= option
    return re.compile(pattern, flags)


def match_group(match: re.Match[str] | None, index: Any, default: int = 1) -> str:
    if match is None:
        return ""
    try:
        value = match.group(int(index if index is not None else default))
    except (IndexError, TypeError, ValueError):
        return ""
    return str(value or "").strip()


def numeric_values(value: Any) -> list[str]:
    return [match.replace(",", "") for match in re.findall(r"-?\d+(?:[.,]\d+)?", str(value or ""))]


def selector_value(value: Any, rule: dict[str, Any], group: Any = 1, fallback_text: bool = False) -> str:
    text = str(value or "").strip()
    if not text:
        return ""
    pattern = rule_regex(rule)
    if pattern:
        match = pattern.search(text)
        values = numeric_values(match.group(0)) if match else []
        return match_group(match, group) or (values[0] if values else "")
    if fallback_text:
        return text
    values = numeric_values(text)
    return values[0] if values else ""


def format_currency_amount(value: Any, currency: Any = None, symbol: Any = "") -> str:
    amount = normalize_amount(str(value))
    if symbol:
        return f"{symbol}{amount}"
    if currency == "USD":
        return f"${amount}"
    if currency == "CNY":
        return f"¥{amount}"
    return f"{amount} {currency}" if currency else amount


def format_quota_value(used: Any, limit: Any, currency: Any = None, symbol: Any = "") -> str:
    effective_symbol = symbol or ("$" if not currency else "")
    return (
        f"{format_currency_amount(used, currency, effective_symbol)} / "
        f"{format_currency_amount(limit, currency, effective_symbol)}"
    )


def parse_page_tokens(tokens: list[str], parser_rules: dict[str, Any]) -> dict[str, Any]:
    balances: list[dict[str, Any]] = []
    usage: list[dict[str, Any]] = []
    text_metrics: list[dict[str, Any]] = []
    seen: set[tuple[str, str, str]] = set()

    def matches(rule: dict[str, Any]) -> Iterator[tuple[re.Match[str], int]]:
        pattern = rule_regex(rule)
        if pattern:
            for index, token in enumerate(tokens):
                match = pattern.search(str(token or "").strip())
                if match:
                    yield match, index

    for rule in parser_rules.get("balances", []):
        if rule.get("selector"):
            continue
        for match, _ in matches(rule):
            label = str(rule.get("label") or match_group(match, rule.get("labelGroup")) or "余额")
            amount = match_group(match, rule.get("valueGroup"), 1)
            key = ("balance", label, amount)
            if not amount or key in seen:
                continue
            seen.add(key)
            balances.append(balance_metric(str(rule.get("key") or rule.get("id") or "balance"), label, normalize_amount(amount), rule.get("currency")))
            if rule.get("limit") and len(balances) >= int(rule["limit"]):
                break

    for rule in parser_rules.get("quotas", []):
        if rule.get("selector") or rule.get("usedSelector") or rule.get("limitSelector"):
            continue
        for match, token_index in matches(rule):
            used_raw = match_group(match, rule.get("usedGroup"), 1)
            limit_raw = match_group(match, rule.get("limitGroup"), 2)
            try:
                used, limit = float(used_raw), float(limit_raw)
            except ValueError:
                continue
            if limit <= 0:
                continue
            label = str(rule.get("label") or match_group(match, rule.get("labelGroup")) or "用量")
            value = format_quota_value(used_raw, limit_raw, rule.get("currency"), rule.get("symbol"))
            key = ("usage", label, value)
            if key in seen:
                continue
            seen.add(key)
            reset_in = None
            reset_pattern = rule_regex(rule, "resetPattern", "resetFlags")
            if reset_pattern:
                lookahead = int(rule.get("resetLookahead") or 6)
                for token in tokens[token_index : token_index + lookahead] + tokens:
                    reset_match = reset_pattern.search(token)
                    if reset_match:
                        reset_in = match_group(reset_match, rule.get("resetGroup"), 1)
                        break
            usage.append(usage_metric(str(rule.get("key") or rule.get("id") or "usage"), label, round(used / limit * 100), value, reset_in))
            if rule.get("limit") and len(usage) >= int(rule["limit"]):
                break

    for rule in parser_rules.get("textMetrics", []):
        if rule.get("selector"):
            continue
        for match, _ in matches(rule):
            value = str(rule.get("staticValue")) if rule.get("staticValue") is not None else match_group(match, rule.get("valueGroup"), 1)
            label = str(rule.get("label") or match_group(match, rule.get("labelGroup")) or "指标")
            key = ("text", label, value)
            if not value or key in seen:
                continue
            seen.add(key)
            text_metrics.append(text_metric(str(rule.get("key") or rule.get("id") or f"metric_{len(text_metrics) + 1}"), label, value))
            if rule.get("limit") and len(text_metrics) >= int(rule["limit"]):
                break
    return {"balances": balances, "usage": usage, "textMetrics": text_metrics, "metrics": balances + usage + text_metrics}


def parse_selector_results(selector_results: dict[str, Any], parser_rules: dict[str, Any]) -> dict[str, Any]:
    balances: list[dict[str, Any]] = []
    usage: list[dict[str, Any]] = []
    text_metrics: list[dict[str, Any]] = []
    diagnostics: list[dict[str, Any]] = []

    def first(values: Any) -> str:
        return next((str(value).strip() for value in values or [] if str(value).strip()), "")

    def diagnostic(rule: dict[str, Any], result: dict[str, Any], status: str, error: str | None = None) -> None:
        diagnostics.append({
            "ruleId": rule.get("id"),
            "label": rule.get("label") or rule.get("id"),
            "pageId": rule.get("pageId") or "main",
            "status": status,
            "matchCount": result.get("matchCount", 0),
            "samples": (result.get("values") or [])[:3],
            "error": error,
        })

    for rule in parser_rules.get("balances", []):
        if not rule.get("selector"):
            continue
        result = selector_results.get(rule.get("id"), {})
        amount = selector_value(first(result.get("values")), rule, rule.get("valueGroup", 1))
        if not amount:
            diagnostic(rule, result, "not_found")
            continue
        balances.append(balance_metric(str(rule.get("key") or rule.get("id") or "balance"), str(rule.get("label") or "余额"), normalize_amount(amount), rule.get("currency")))
        diagnostic(rule, result, "matched")

    for rule in parser_rules.get("quotas", []):
        if not (rule.get("selector") or rule.get("usedSelector") or rule.get("limitSelector")):
            continue
        result = selector_results.get(rule.get("id"), {})
        separate = rule.get("mode") == "separate" or rule.get("usedSelector") or rule.get("limitSelector")
        if separate:
            used_rule = {**rule, "pattern": rule.get("usedPattern") or rule.get("pattern"), "flags": rule.get("usedFlags") or rule.get("flags")}
            limit_rule = {**rule, "pattern": rule.get("limitPattern") or rule.get("pattern"), "flags": rule.get("limitFlags") or rule.get("flags")}
            used_raw = selector_value(first(result.get("usedValues")), used_rule, rule.get("usedGroup", 1))
            limit_raw = selector_value(first(result.get("limitValues")), limit_rule, rule.get("limitGroup", 1))
        else:
            raw = first(result.get("values"))
            pattern = rule_regex(rule)
            match = pattern.search(raw) if pattern else None
            numbers = numeric_values(raw)
            used_raw = match_group(match, rule.get("usedGroup"), 1) if match else (numbers[0] if numbers else "")
            limit_raw = match_group(match, rule.get("limitGroup"), 2) if match else (numbers[1] if len(numbers) > 1 else "")
        try:
            used, limit = float(used_raw), float(limit_raw)
        except ValueError:
            diagnostic(rule, result, "parse_failed", "Selected text did not contain a valid used/limit pair")
            continue
        if limit <= 0:
            diagnostic(rule, result, "parse_failed", "Selected text did not contain a positive limit")
            continue
        reset_rule = {**rule, "pattern": rule.get("resetPattern"), "flags": rule.get("resetFlags") or rule.get("flags")}
        reset_in = selector_value(first(result.get("resetValues")), reset_rule, rule.get("resetGroup", 1), fallback_text=True)
        usage.append(usage_metric(str(rule.get("key") or rule.get("id") or "usage"), str(rule.get("label") or "用量"), round(used / limit * 100), format_quota_value(used_raw, limit_raw, rule.get("currency"), rule.get("symbol")), reset_in or None))
        diagnostic(rule, result, "matched")

    for rule in parser_rules.get("textMetrics", []):
        if not rule.get("selector"):
            continue
        result = selector_results.get(rule.get("id"), {})
        value = selector_value(first(result.get("values")), rule, rule.get("valueGroup", 1), fallback_text=True)
        if not value:
            diagnostic(rule, result, "not_found")
            continue
        text_metrics.append(text_metric(str(rule.get("key") or rule.get("id") or f"metric_{len(text_metrics) + 1}"), str(rule.get("label") or "指标"), value))
        diagnostic(rule, result, "matched")
    return {"balances": balances, "usage": usage, "textMetrics": text_metrics, "metrics": balances + usage + text_metrics, "diagnostics": diagnostics}
