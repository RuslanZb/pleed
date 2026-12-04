"""Child-process helpers shared by the queue (pipeline jobs) and the hooks (run-command)."""

from __future__ import annotations

import contextlib
import os
import signal
import subprocess
from pathlib import Path

__all__ = ["kill_group_of_file", "kill_tree", "reap"]


def kill_tree(proc: subprocess.Popen) -> None:
    """Kill the child and everything it started. The child leads its own process group
    (``start_new_session``), so on POSIX the whole group goes; elsewhere only the child."""
    if os.name == "posix":
        with contextlib.suppress(ProcessLookupError):
            os.killpg(proc.pid, signal.SIGKILL)
    else:  # pragma: no cover - no process groups to signal
        proc.kill()


def reap(proc: subprocess.Popen) -> None:
    """Collect a killed child; a grandchild that left the group may hold the pipes open."""
    try:
        proc.communicate(timeout=5)
    except subprocess.TimeoutExpired:
        proc.kill()


def kill_group_of_file(pid_file: Path) -> None:
    """Kill the process group whose leader's pid is written in ``pid_file`` (then remove the file).

    For a child that leads a group of its own, out of reach of the parent's kill (the hooks'
    run-command inside a pipeline process): whoever kills the parent calls this too.
    """
    try:
        pid = int(pid_file.read_text(encoding="utf-8").strip())
    except (OSError, ValueError):
        return
    pid_file.unlink(missing_ok=True)
    if os.name == "posix" and pid > 1:
        with contextlib.suppress(ProcessLookupError, PermissionError):
            os.killpg(pid, signal.SIGKILL)
