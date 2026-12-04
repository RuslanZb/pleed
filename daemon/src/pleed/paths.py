"""Filesystem locations. Env ``PLEED_HOME`` puts everything under one root (tests, dev)."""

from __future__ import annotations

import os
from pathlib import Path

import platformdirs

APP_NAME = "pleed"


def _home_override() -> Path | None:
    value = os.environ.get("PLEED_HOME")
    return Path(value).expanduser() if value else None


def config_dir() -> Path:
    root = _home_override()
    return root / "config" if root else Path(platformdirs.user_config_dir(APP_NAME))


def data_dir() -> Path:
    root = _home_override()
    return root / "data" if root else Path(platformdirs.user_data_dir(APP_NAME))


def sessions_dir() -> Path:
    return data_dir() / "sessions"


def default_output_dir() -> Path:
    root = _home_override()
    base = root if root else Path.home() / APP_NAME
    return base / "transcripts"
