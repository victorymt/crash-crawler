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
]
