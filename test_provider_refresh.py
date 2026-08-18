import threading
import unittest

from provider_runtime.config import ProviderConfig
from provider_runtime.refresh import refresh_all_configs, refresh_channel_configs


def config(provider_id: str, provider_type: str) -> ProviderConfig:
    return ProviderConfig(
        id=provider_id,
        name=provider_id.title(),
        type=provider_type,
        target_url=f"https://{provider_id}.example.test",
        mode="api" if provider_type == "api" else "page",
    )


class Session:
    def __init__(self, events):
        self.events = events

    def __enter__(self):
        self.events.append("enter")
        return self

    def __exit__(self, *_args):
        self.events.append("exit")


class ProviderRefreshRuntimeTests(unittest.TestCase):
    def test_refresh_all_reuses_one_browser_session_and_preserves_order(self):
        configs = [config("browser", "browser"), config("api", "api")]
        session_events = []
        seen = []

        def refresh(current, browser):
            seen.append((current.id, browser is not None))
            return {"id": current.id, "status": "ok"}

        result = refresh_all_configs(
            configs,
            refresh=refresh,
            browser_session_factory=lambda: Session(session_events),
            uses_browser=lambda current: current.type == "browser",
        )

        self.assertEqual(result, [{"id": "browser", "status": "ok"}, {"id": "api", "status": "ok"}])
        self.assertEqual(session_events, ["enter", "exit"])
        self.assertEqual(sorted(seen), [("api", False), ("browser", True)])

    def test_refresh_all_reports_cancelled_configs_without_calling_adapter(self):
        configs = [config("one", "api"), config("two", "browser")]
        cancel_event = threading.Event()
        cancel_event.set()
        calls = []
        progress = []

        result = refresh_all_configs(
            configs,
            refresh=lambda current, _browser: calls.append(current.id),
            browser_session_factory=lambda: Session([]),
            uses_browser=lambda current: current.type == "browser",
            cancel_event=cancel_event,
            progress=lambda event, current, snapshot: progress.append(
                (event, current.id, snapshot["status"])
            ),
        )

        self.assertEqual(calls, [])
        self.assertEqual([snapshot["status"] for snapshot in result], ["cancelled", "cancelled"])
        self.assertCountEqual(
            progress,
            [("completed", "two", "cancelled"), ("completed", "one", "cancelled")],
        )

    def test_refresh_channels_isolates_failures_and_keeps_browser_order(self):
        configs = [config("browser", "browser"), config("api", "api")]
        session_events = []

        def refresh(current, _browser):
            if current.id == "browser":
                raise RuntimeError("session unavailable")
            return {"id": current.id, "status": "ok"}

        result = refresh_channel_configs(
            configs,
            refresh=refresh,
            browser_session_factory=lambda: Session(session_events),
            uses_browser=lambda current: current.type == "browser",
        )

        self.assertEqual(result[0]["status"], "error")
        self.assertEqual(result[0]["error"], "session unavailable")
        self.assertEqual(result[1], {"id": "api", "status": "ok"})
        self.assertEqual(session_events, ["enter", "exit"])


if __name__ == "__main__":
    unittest.main()
