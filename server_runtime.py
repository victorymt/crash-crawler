"""Background refresh job coordination for the local dashboard server."""

from __future__ import annotations

import copy
import inspect
import json
import os
import tempfile
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path

from providers import ProviderManager, RefreshBusyError


ROOT = Path(__file__).resolve().parent
REFRESH_JOB_FILE = Path(os.environ.get("PROVIDER_REFRESH_JOB", ROOT / ".refresh-job.json"))
CHANNEL_REFRESH_JOB_FILE = Path(
    os.environ.get("PROVIDER_CHANNEL_REFRESH_JOB", ROOT / ".refresh-channel-job.json")
)


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


class RefreshJobManager:
    """Run one refresh batch in the background and expose its live progress."""

    def __init__(
        self,
        manager: ProviderManager,
        job_file: Path = REFRESH_JOB_FILE,
        operation: str = "all",
    ) -> None:
        self.manager = manager
        self.job_file = Path(job_file)
        self.operation = operation
        self._lock = threading.RLock()
        self._cancel_event: threading.Event | None = None
        self._job: dict[str, object] | None = self._load()
        if self._job and self._job.get("status") in {"running", "cancelling"}:
            self._job["status"] = "interrupted"
            self._job["error"] = "服务重启导致刷新任务中断"
            self._job["finishedAt"] = utc_now()
            self._persist()

    def _load(self) -> dict[str, object] | None:
        try:
            data = json.loads(self.job_file.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return None
        return data if isinstance(data, dict) and data.get("id") else None

    def _persist(self) -> None:
        if self._job is None:
            return
        self.job_file.parent.mkdir(parents=True, exist_ok=True)
        fd, temp_name = tempfile.mkstemp(
            prefix=f".{self.job_file.name}.", suffix=".tmp", dir=self.job_file.parent
        )
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(self._job, handle, ensure_ascii=False, indent=2)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temp_name, self.job_file)
        finally:
            try:
                os.unlink(temp_name)
            except FileNotFoundError:
                pass

    def start(self, source: str = "manual", configs=None) -> tuple[dict[str, object], bool]:
        with self._lock:
            if self._job and self._job["status"] in {"running", "cancelling"}:
                return copy.deepcopy(self._job), False
            active = self.manager.active_refresh()
            if active:
                raise RefreshBusyError(f"refresh already running: {active}")
            if configs is None:
                configs = (
                    self.manager.enabled_configs()
                    if self.operation == "all"
                    else self.manager.channel_configs()
                )
            else:
                configs = copy.deepcopy([config for config in configs if config.enabled])
            job_id = uuid.uuid4().hex
            self._job = {
                "id": job_id,
                "status": "running",
                "source": source,
                "total": len(configs),
                "completed": 0,
                "successCount": 0,
                "failureCount": 0,
                "cancelledCount": 0,
                "startedAt": utc_now(),
                "finishedAt": None,
                "cancelRequestedAt": None,
                "error": None,
                "providers": [
                    {"id": config.id, "name": config.name, "status": "queued", "error": None}
                    for config in configs
                ],
            }
            cancel_event = threading.Event()
            self._cancel_event = cancel_event
            self._persist()
            thread = threading.Thread(
                target=self._run,
                args=(job_id, configs, cancel_event),
                name=f"provider-refresh-{job_id[:8]}",
                daemon=True,
            )
            thread.start()
            return copy.deepcopy(self._job), True

    def retry_failed(self) -> tuple[dict[str, object] | None, bool]:
        with self._lock:
            if not self._job or self._job.get("status") in {"running", "cancelling"}:
                return copy.deepcopy(self._job), False
            failed_ids = {
                item.get("id")
                for item in self._job.get("providers", [])
                if item.get("status") == "failed"
            }
            available_configs = (
                self.manager.enabled_configs()
                if self.operation == "all"
                else self.manager.channel_configs()
            )
            configs = [config for config in available_configs if config.id in failed_ids]
            if not configs:
                return copy.deepcopy(self._job), False
        return self.start(source="retry", configs=configs)

    def cancel(self) -> tuple[dict[str, object] | None, bool]:
        with self._lock:
            if not self._job or self._job.get("status") not in {"running", "cancelling"}:
                return copy.deepcopy(self._job), False
            if self._cancel_event:
                self._cancel_event.set()
            if self._job.get("status") == "running":
                self._job["status"] = "cancelling"
                self._job["cancelRequestedAt"] = utc_now()
                self._persist()
            return copy.deepcopy(self._job), True

    def current(self) -> dict[str, object] | None:
        with self._lock:
            return copy.deepcopy(self._job)

    def _progress(self, job_id: str, event: str, config, snapshot) -> None:
        with self._lock:
            if not self._job or self._job["id"] != job_id:
                return
            item = next((row for row in self._job["providers"] if row["id"] == config.id), None)
            if not item:
                return
            if event == "started":
                item["status"] = "refreshing"
                self._persist()
                return
            if event != "completed" or item["status"] in {"succeeded", "failed", "cancelled"}:
                return
            if snapshot and snapshot.get("status") == "cancelled":
                item["status"] = "cancelled"
                item["error"] = snapshot.get("error") or "刷新已取消"
                self._job["completed"] += 1
                self._job["cancelledCount"] += 1
                self._persist()
                return
            failed = not snapshot or snapshot.get("status") != "ok"
            if self.operation == "channels" and snapshot:
                failed = bool(
                    failed
                    or snapshot.get("channelError")
                    or snapshot.get("channelsStale") is True
                )
            item["status"] = "failed" if failed else "succeeded"
            item["error"] = (
                (snapshot.get("error") or snapshot.get("channelError"))
                if failed and snapshot
                else None
            )
            self._job["completed"] += 1
            self._job["failureCount" if failed else "successCount"] += 1
            self._persist()

    def _run(self, job_id: str, configs, cancel_event: threading.Event) -> None:
        try:
            refresh_kwargs = {
                "progress": lambda event, config, snapshot: self._progress(
                    job_id, event, config, snapshot
                ),
                "configs": configs,
            }
            refresh_method = getattr(
                self.manager,
                "refresh_channels" if self.operation == "channels" else "refresh_all",
            )
            if "cancel_event" in inspect.signature(refresh_method).parameters:
                refresh_kwargs["cancel_event"] = cancel_event
            refresh_method(**refresh_kwargs)
        except Exception as exc:
            with self._lock:
                if not self._job or self._job["id"] != job_id:
                    return
                cancelled = cancel_event.is_set()
                for item in self._job["providers"]:
                    if item["status"] not in {"succeeded", "failed", "cancelled"}:
                        item["status"] = "cancelled" if cancelled else "failed"
                        item["error"] = "刷新已取消" if cancelled else str(exc)
                        self._job["completed"] += 1
                        self._job["cancelledCount" if cancelled else "failureCount"] += 1
                self._job["status"] = "cancelled" if cancelled else "failed"
                self._job["error"] = str(exc)
                self._job["finishedAt"] = utc_now()
                self._persist()
            return
        with self._lock:
            if self._job and self._job["id"] == job_id:
                self._job["status"] = "cancelled" if cancel_event.is_set() else "completed"
                if cancel_event.is_set():
                    self._job["error"] = "刷新已取消"
                self._job["finishedAt"] = utc_now()
                self._persist()
                self._cancel_event = None


class AutoRefreshScheduler:
    def __init__(self, refresh_jobs: RefreshJobManager) -> None:
        self.refresh_jobs = refresh_jobs
        self.minutes = 0
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, name="provider-auto-refresh", daemon=True)

    def start(self, minutes: int = 0) -> None:
        self.minutes = minutes
        if not self._thread.is_alive():
            self._thread.start()

    def configure(self, minutes: int) -> None:
        self.minutes = minutes
        self._wake.set()

    def close(self) -> None:
        self._stop.set()
        self._wake.set()
        if self._thread.is_alive():
            self._thread.join(timeout=2)

    def _run(self) -> None:
        while not self._stop.is_set():
            interval = max(0, self.minutes) * 60
            if not interval:
                self._wake.wait()
                self._wake.clear()
                continue
            if self._wake.wait(interval):
                self._wake.clear()
                continue
            try:
                self.refresh_jobs.start(source="automatic")
            except Exception as exc:
                print(f"[server] automatic refresh failed: {exc}")

