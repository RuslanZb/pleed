"""macOS: a launchd user agent (``~/Library/LaunchAgents/io.github.pleed.plist``)."""

from __future__ import annotations

import os
import plistlib
import re
import subprocess
import tempfile
import time
from pathlib import Path

from pleed import paths
from pleed.service.base import SERVE_ARGS, ServiceError, ServiceStatus

__all__ = ["EXIT_TIMEOUT_S", "LABEL", "LaunchdManager"]

LABEL = "io.github.pleed"
# launchd sends SIGKILL this long after SIGTERM. The daemon's own shutdown (queue.STOP_GRACE_S +
# queue.KILL_WAIT_S at most, plus the HTTP server) must fit well inside it; the default is 20 s.
EXIT_TIMEOUT_S = 30
_BOOTSTRAP_TRIES = 5  # bootstrap right after bootout can fail until launchd has let go
_BOOTSTRAP_PAUSE_S = 0.4
_PID = re.compile(r"^\s*pid = \d+\s*$", re.MULTILINE)
# launchd's own PATH is only the system folders. Homebrew's (Apple silicon, then Intel) come first
# among the extras, so the ffmpeg the docs tell people to install is found by the daemon too.
_EXTRA_PATH = ("/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin")
_LAUNCHD_PATH = ("/usr/bin", "/bin", "/usr/sbin", "/sbin")


def service_path(shell_path: str | None) -> str:
    """The PATH the service runs with: the installing shell's absolute folders, then Homebrew's,
    then launchd's default, each once."""
    folders = [p for p in (shell_path or "").split(os.pathsep) if p.startswith("/")]
    return ":".join(dict.fromkeys([*folders, *_EXTRA_PATH, *_LAUNCHD_PATH]))


class LaunchdManager:
    def __init__(self) -> None:
        self._sleep = time.sleep  # test seam

    # ---- paths -----------------------------------------------------------------------------

    @staticmethod
    def plist_path() -> Path:
        return Path.home() / "Library" / "LaunchAgents" / f"{LABEL}.plist"

    @staticmethod
    def log_path() -> Path:
        return paths.data_dir() / "daemon.log"

    @staticmethod
    def _domain() -> str:
        return f"gui/{os.getuid()}"

    # ---- ServiceManager --------------------------------------------------------------------

    def render(self, exe: list[str]) -> dict:
        log = str(self.log_path())
        plist: dict = {
            "Label": LABEL,
            "ProgramArguments": [*exe, *SERVE_ARGS],
            "RunAtLoad": True,
            "KeepAlive": True,
            "ExitTimeOut": EXIT_TIMEOUT_S,
            "StandardOutPath": log,
            "StandardErrorPath": log,
        }
        # Tools the daemon and its children run by name (ffmpeg for GigaAM, a run-command) must be
        # found as in the shell that installed it.
        env = {"PATH": service_path(os.environ.get("PATH"))}
        home = os.environ.get("PLEED_HOME")
        if home:  # the service must see the same directories as the shell that installed it
            env["PLEED_HOME"] = home
        plist["EnvironmentVariables"] = env
        return plist

    def install(self, exe: list[str]) -> None:
        target = self.plist_path()
        target.parent.mkdir(parents=True, exist_ok=True)
        self.log_path().parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=target.parent, prefix=f".{LABEL}-", suffix=".tmp")
        try:
            with os.fdopen(fd, "wb") as f:
                plistlib.dump(self.render(exe), f)
            os.replace(tmp, target)
        except BaseException:
            Path(tmp).unlink(missing_ok=True)
            raise
        self._launchctl("bootout", f"{self._domain()}/{LABEL}")  # replace a loaded older copy
        failure = ""
        for attempt in range(_BOOTSTRAP_TRIES):
            result = self._launchctl("bootstrap", self._domain(), str(target))
            if result.returncode == 0:
                return
            failure = (result.stderr or result.stdout or "").strip() or f"exit code {result.returncode}"
            if attempt < _BOOTSTRAP_TRIES - 1:
                self._sleep(_BOOTSTRAP_PAUSE_S)
        raise ServiceError(f"launchctl bootstrap failed: {failure}")

    def uninstall(self) -> None:
        self._launchctl("bootout", f"{self._domain()}/{LABEL}")  # fails harmlessly when not loaded
        self.plist_path().unlink(missing_ok=True)

    def status(self) -> ServiceStatus:
        if not self.plist_path().exists():
            return "not_installed"
        result = self._launchctl("print", f"{self._domain()}/{LABEL}")
        if result.returncode == 0 and _PID.search(result.stdout or ""):
            return "running"
        return "stopped"

    # ---- internals -------------------------------------------------------------------------

    @staticmethod
    def _launchctl(*args: str) -> subprocess.CompletedProcess[str]:
        try:
            return subprocess.run(
                ["launchctl", *args], check=False, capture_output=True, text=True, timeout=30
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise ServiceError(f"launchctl {args[0]} failed: {exc}") from exc
