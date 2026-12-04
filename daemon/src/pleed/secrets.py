"""API keys live only in the OS keychain (service ``pleed``), never in TOML or logs."""

from __future__ import annotations

import contextlib

import keyring
from keyring.errors import KeyringError, PasswordDeleteError

SERVICE = "pleed"


def get(name: str) -> str | None:
    return keyring.get_password(SERVICE, name)


def stored(name: str) -> bool | None:
    """Whether a value is stored under ``name``; None when the keychain cannot be read at all (no
    keyring backend, as on a headless Linux, or a locked keychain). Never reveals the value."""
    try:
        return bool(get(name))
    except KeyringError:
        return None


def set(name: str, value: str) -> None:  # noqa: A001 - public API name fixed by the plan
    keyring.set_password(SERVICE, name, value)


def delete(name: str) -> None:
    with contextlib.suppress(PasswordDeleteError):
        keyring.delete_password(SERVICE, name)
