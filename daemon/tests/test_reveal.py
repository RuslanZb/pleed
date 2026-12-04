"""Showing a session output in the file manager: the command per system, and never a shell."""

from __future__ import annotations

import subprocess
from pathlib import Path, PureWindowsPath

import pytest

from pleed import reveal

# Default output names have spaces: "{date} {time} {platform} {title}".
POSIX = Path("/x/out/2026-12-04 1036 meet Weekly sync.md")
WINDOWS = PureWindowsPath(r"C:\pleed\transcripts\2026-12-04 1036 meet Weekly sync.md")


def test_mac_and_linux_get_argument_lists():
    assert reveal.command(POSIX, "darwin") == ["open", "-R", str(POSIX)]
    assert reveal.command(POSIX, "linux") == ["xdg-open", str(POSIX.parent)]


def test_windows_gets_one_command_string_with_the_path_quoted_after_select():
    # explorer.exe parses its own command line: the list form becomes "/select,C:\…\a b.md" (quoted
    # as a whole), which explorer misreads and opens Documents instead. The documented form quotes
    # only the path.
    assert reveal.command(WINDOWS, "win32") == (
        r'explorer /select,"C:\pleed\transcripts\2026-12-04 1036 meet Weekly sync.md"'
    )


def test_a_windows_path_with_a_quote_is_refused():
    # Windows forbids " in file names; one here could only break out of the quoting.
    with pytest.raises(reveal.RevealError):
        reveal.command(PureWindowsPath(r'C:\x\a" & calc.md'), "win32")


@pytest.mark.parametrize("platform", ["darwin", "linux", "win32"])
def test_reveal_runs_the_command_without_a_shell(monkeypatch, platform):
    target = WINDOWS if platform == "win32" else POSIX
    seen: list[tuple[object, dict]] = []

    def run(cmd, **kwargs):
        seen.append((cmd, kwargs))
        return subprocess.CompletedProcess(cmd, 1 if platform == "win32" else 0)  # explorer answers 1

    monkeypatch.setattr(reveal.subprocess, "run", run)
    reveal.reveal(target, platform=platform)
    ((cmd, kwargs),) = seen
    assert cmd == reveal.command(target, platform)
    assert kwargs.get("shell", False) is False
    assert kwargs["timeout"] == reveal.TIMEOUT_S


def test_a_failing_file_manager_is_reported_outside_windows(monkeypatch):
    monkeypatch.setattr(reveal.subprocess, "run", lambda cmd, **kw: subprocess.CompletedProcess(cmd, 3))
    with pytest.raises(reveal.RevealError):
        reveal.reveal(POSIX, platform="linux")
