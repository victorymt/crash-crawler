"""Internal provider runtime modules.

The public ``providers`` module remains the compatibility facade used by the
CLI, web server, and existing integrations.
"""

from .browser import evaluate_with_frame_retry, goto_with_frame_retry, is_transient_frame_error
from .config import (
    MAX_PROVIDER_NOTE_LENGTH,
    PROVIDER_SCHEMA_VERSION,
    ProviderConfig,
    normalize_parser_rules,
)
from .errors import (
    MissingCookieError,
    NotLoggedInError,
    ParserNeedsFixtureError,
    ProviderError,
    RefreshBusyError,
)
from .opencode import (
    next_non_usage_token,
    parse_balance_tokens,
    parse_legacy as parse_opencode_legacy,
    reset_text as opencode_reset_text,
    usage_label as opencode_usage_label,
)
from .generic import parse_page_tokens, parse_selector_results
from .refresh import (
    BrowserPredicate,
    BrowserSessionFactory,
    CancelEvent,
    ProgressCallback,
    RefreshCallback,
    refresh_all_configs,
    refresh_channel_configs,
)

__all__ = [
    "ProviderConfig",
    "PROVIDER_SCHEMA_VERSION",
    "MAX_PROVIDER_NOTE_LENGTH",
    "normalize_parser_rules",
    "ProviderError",
    "RefreshBusyError",
    "NotLoggedInError",
    "MissingCookieError",
    "ParserNeedsFixtureError",
    "is_transient_frame_error",
    "evaluate_with_frame_retry",
    "goto_with_frame_retry",
    "next_non_usage_token",
    "parse_balance_tokens",
    "parse_opencode_legacy",
    "opencode_reset_text",
    "opencode_usage_label",
    "parse_page_tokens",
    "parse_selector_results",
    "BrowserPredicate",
    "BrowserSessionFactory",
    "CancelEvent",
    "ProgressCallback",
    "RefreshCallback",
    "refresh_all_configs",
    "refresh_channel_configs",
]
