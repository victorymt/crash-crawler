"""Small browser navigation primitives shared by Provider adapters."""

from __future__ import annotations

import re
from typing import Any


FRAME_REMOVED_RE = re.compile(
    r"frame with id .* was removed|frame was detached|execution context was destroyed",
    re.I,
)


def is_transient_frame_error(error: BaseException) -> bool:
    return bool(FRAME_REMOVED_RE.search(str(error)))


def evaluate_with_frame_retry(page, script: str, argument: Any = None) -> Any:
    """Evaluate in the current page, recovering once from a detached frame."""
    for attempt in range(2):
        try:
            return page.evaluate(script, argument)
        except Exception as exc:
            if not is_transient_frame_error(exc) or attempt:
                raise
            try:
                page.reload(wait_until="domcontentloaded", timeout=30000)
            except Exception:
                pass
    raise RuntimeError("unreachable")


def goto_with_frame_retry(page, url: str, **kwargs: Any) -> Any:
    """Navigate once more when an SPA detaches the current main frame."""
    for attempt in range(2):
        try:
            return page.goto(url, **kwargs)
        except Exception as exc:
            if not is_transient_frame_error(exc) or attempt:
                raise
            try:
                page.reload(wait_until="domcontentloaded", timeout=30000)
            except Exception:
                pass
    raise RuntimeError("unreachable")

