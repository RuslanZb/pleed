"""Windows Chrome Native Messaging host for launching the installed local daemon."""

from __future__ import annotations

import json
import os
import struct
import sys
import tempfile
import time
from pathlib import Path
from typing import BinaryIO

from pleed import CHROME_EXTENSION_IDS, PROTOCOL_VERSION, __version__, _fs, client, paths
from pleed.service.base import ServiceError

HOST = "org.pleed.launch"
KEY = rf"Software\Google\Chrome\NativeMessagingHosts\{HOST}"
LAUNCHER = "pleed-native.exe"
MAX_REQUEST = 128
START_TIMEOUT_S = 9.0
HEADER = struct.Struct("=I")


def manifest_path() -> Path:
    return paths.config_dir() / "native-messaging" / f"{HOST}.json"


def _registry_path() -> Path | None:
    if sys.platform != "win32":
        return None
    import winreg

    try:
        with winreg.OpenKey(
            winreg.HKEY_CURRENT_USER, KEY, access=winreg.KEY_READ | winreg.KEY_WOW64_32KEY
        ) as key:
            value, kind = winreg.QueryValueEx(key, "")
    except FileNotFoundError:
        return None
    return Path(value) if kind == winreg.REG_SZ and isinstance(value, str) else None


def installed() -> bool:
    """Whether Chrome's registry entry points at this profile's manifest."""
    return _registry_path() == manifest_path()


def configured() -> bool:
    """Keep the saved launch mode even if Chrome's registry entry is unavailable."""
    return sys.platform == "win32" and not os.environ.get("PLEED_HOME") and manifest_path().is_file()


def _check_windows() -> None:
    if sys.platform != "win32" or os.environ.get("PLEED_HOME"):
        raise ValueError("the Chrome launcher requires Windows and the standard Pleed profile")


def register(extension_id: str) -> Path:
    _check_windows()
    import winreg

    if extension_id not in CHROME_EXTENSION_IDS:
        raise ValueError("not a supported Pleed Chrome extension ID")
    host = Path(sys.executable).with_name(LAUNCHER)
    if not host.is_file():
        raise ValueError(f"the Pleed native launcher is missing: {host}")
    path = manifest_path()
    current = _registry_path()
    if current is not None and current != path:
        raise ValueError("a different native host is already registered for Pleed")
    path.parent.mkdir(parents=True, exist_ok=True)
    contents = {
        "name": HOST,
        "description": "Start the installed Pleed daemon",
        "path": str(host),
        "type": "stdio",
        "allowed_origins": [f"chrome-extension://{extension_id}/"],
    }
    with tempfile.NamedTemporaryFile(dir=path.parent, encoding="utf-8", mode="w", delete=False) as temp:
        temporary = Path(temp.name)
        json.dump(contents, temp)
    try:
        _fs.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)
    with winreg.CreateKeyEx(
        winreg.HKEY_CURRENT_USER, KEY, access=winreg.KEY_SET_VALUE | winreg.KEY_WOW64_32KEY
    ) as key:
        winreg.SetValueEx(key, "", 0, winreg.REG_SZ, str(path))
    return path


def unregister() -> None:
    if sys.platform != "win32" or not installed():
        return
    import winreg

    winreg.DeleteKeyEx(winreg.HKEY_CURRENT_USER, KEY, access=winreg.KEY_WOW64_32KEY)
    manifest_path().unlink(missing_ok=True)


def accepts_request(stream: BinaryIO) -> bool:
    """Accept exactly one small fixed command, with no supplied arguments."""
    header = stream.read(HEADER.size)
    if len(header) != HEADER.size:
        return False
    length = HEADER.unpack(header)[0]
    if not 0 < length <= MAX_REQUEST:
        return False
    body = stream.read(length)
    try:
        return len(body) == length and json.loads(body.decode("utf-8"), object_pairs_hook=tuple) == (
            ("action", "start"),
        )
    except (UnicodeError, ValueError):
        return False


def _allowed_origin(origin: str) -> bool:
    try:
        origins = [f"chrome-extension://{extension_id}/" for extension_id in CHROME_EXTENSION_IDS]
        if origin not in origins or not installed():
            return False
        manifest = json.loads(manifest_path().read_text(encoding="utf-8"))
        return manifest["allowed_origins"] == [origin]
    except (OSError, ValueError, KeyError, TypeError):
        return False


def start() -> bool:
    """The task's IgnoreNew policy makes simultaneous requests safe."""
    from pleed.service.windows import TaskSchedulerManager

    def compatible() -> bool:
        health = client.health(timeout=0.4)
        return (
            health is not None
            and health.get("protocol") == PROTOCOL_VERSION
            and health.get("version") == __version__
        )

    if compatible():
        return True
    TaskSchedulerManager().start_on_demand()
    deadline = time.monotonic() + START_TIMEOUT_S
    while time.monotonic() < deadline:
        if compatible():
            return True
        time.sleep(0.15)
    return False


def main() -> None:
    try:
        origin = sys.argv[1] if len(sys.argv) > 1 else ""
        ok = _allowed_origin(origin) and accepts_request(sys.stdin.buffer) and start()
    except (OSError, ServiceError, ValueError, KeyError):
        ok = False
    payload = json.dumps({"ok": ok}).encode("utf-8")
    sys.stdout.buffer.write(HEADER.pack(len(payload)) + payload)
    sys.stdout.buffer.flush()
