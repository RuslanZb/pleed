"""Show a file in the system file manager (the settings page's «Open» on a session output).

Never a shell. macOS ``open -R`` selects the file in Finder and elsewhere ``xdg-open`` opens the folder
(there is no portable way to select a file); both get an argument list. Windows gets one command
string, ``explorer /select,"<path>"``: explorer.exe parses its own command line, and the list form
(which ``subprocess`` quotes as a whole, ``"/select,C:\\a b.md"``) opens Documents instead of
selecting a file with a space in its name. The string goes to CreateProcess as it is, no cmd.exe, and
a Windows path cannot contain ``"``. Which paths may be shown is the caller's decision (the API allows
only a session's own outputs).
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import PurePath

__all__ = ["RevealError", "command", "reveal"]

TIMEOUT_S = 10.0


class RevealError(Exception):
    """The file manager could not be started."""


def command(path: PurePath, platform: str = sys.platform) -> list[str] | str:
    if platform == "darwin":
        return ["open", "-R", str(path)]
    if platform == "win32":
        text = str(path)
        if '"' in text:  # not a valid Windows file name; it could only break out of the quotes
            raise RevealError("a Windows path cannot contain a double quote")
        return f'explorer /select,"{text}"'
    return ["xdg-open", str(path.parent)]


def reveal(path: PurePath, platform: str = sys.platform) -> None:
    cmd = command(path, platform)
    program = cmd.split(" ", 1)[0] if isinstance(cmd, str) else cmd[0]
    try:
        done = subprocess.run(
            cmd, stdin=subprocess.DEVNULL, capture_output=True, timeout=TIMEOUT_S, check=False
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise RevealError(f"{program}: {exc}") from None
    # explorer.exe answers 1 even when it worked
    if done.returncode != 0 and platform != "win32":
        raise RevealError(f"{program} exited with status {done.returncode}")
