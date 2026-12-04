"""A scripted engine for tests: no model, no network."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

import numpy as np

from pleed.engines.base import EngineInfo, PermanentEngineError, Progress

__all__ = ["FakeEngine"]


class FakeEngine:
    """Returns ``<N>`` (``N`` = number of samples) or, with ``{"script": [...]}`` in its options,
    the scripted texts in order. A script item ``{"error": "msg"}`` raises ``RuntimeError``
    (``{"permanent": "msg"}`` raises ``PermanentEngineError``); once the script runs out the
    engine falls back to ``<N>``.
    """

    info = EngineInfo(name="fake", kind="local", languages="*", platforms=["any"])

    def __init__(self, options: Mapping[str, Any] | None = None) -> None:
        self._script: list[Any] = list((options or {}).get("script") or [])

    def available(self) -> tuple[bool, str]:
        return True, ""

    def prepare(self, progress: Progress) -> None:
        progress(None, None, "fake engine ready")

    def transcribe(self, audio: np.ndarray, language: str | None) -> str:
        if self._script:
            item = self._script.pop(0)
            if isinstance(item, Mapping) and "permanent" in item:
                raise PermanentEngineError(str(item["permanent"]))
            if isinstance(item, Mapping) and "error" in item:
                raise RuntimeError(str(item["error"]))
            return str(item)
        return f"<{len(audio)}>"
