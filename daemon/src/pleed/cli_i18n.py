"""Language of the command-line texts, chosen the way the settings page chooses its own."""

from __future__ import annotations

import locale
import os
from collections.abc import Mapping

__all__ = ["pick_language"]

LANGUAGES = ("en", "ru")


def pick_language(setting: str, env: Mapping[str, str] | None = None) -> str:
    """``general.ui_language`` (``auto``, ``en``, ``ru``) plus the system locale -> ``en`` | ``ru``."""
    if setting in LANGUAGES:
        return setting
    env = os.environ if env is None else env
    system = next((env[k] for k in ("LC_ALL", "LC_MESSAGES", "LANG") if env.get(k)), None)
    if system is None:
        system = locale.getlocale()[0] or ""
    return "ru" if system.lower().startswith("ru") else "en"
