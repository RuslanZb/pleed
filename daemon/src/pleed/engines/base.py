"""The speech-to-text engine interface.

An engine turns the audio of one utterance (16 kHz mono float32) into text. The pipeline
cuts the call into utterances per speaker, so an engine needs no diarization and no timestamps.
"""

from __future__ import annotations

import platform
import sys
from collections.abc import Callable
from typing import Literal, Protocol, runtime_checkable

import numpy as np
from pydantic import BaseModel

__all__ = [
    "AllEnginesFailed",
    "Engine",
    "EngineInfo",
    "NoEngineAvailable",
    "PermanentEngineError",
    "Progress",
    "current_platform",
]

# Called by ``prepare`` as ``progress(done_bytes, total_bytes, message)``; the byte counts are None
# while there is nothing to count (checking the cache, loading a key).
Progress = Callable[[int | None, int | None, str], None]


class NoEngineAvailable(Exception):
    """No configured engine can be used; the message says why for every engine tried."""


class AllEnginesFailed(Exception):
    """Every engine of the chain failed and no utterance of the session was transcribed; the
    message says why, per engine."""


class PermanentEngineError(Exception):
    """Raised by ``Engine.transcribe`` when the engine cannot work any more this run (a revoked
    key, an exhausted quota, a model that failed to load). The pipeline stops using the engine
    and moves on to the next one in the chain instead of failing every remaining utterance."""


class EngineInfo(BaseModel):
    name: str
    kind: Literal["local", "cloud"]
    # ISO 639-1 codes the engine can transcribe, or "*" for any.
    languages: list[str] | Literal["*"]
    # Platform tags it runs on, see ``current_platform``; "any" for all.
    platforms: list[str]
    # Keyring entry (service ``pleed``) holding its API key; None when no key is needed.
    needs_key: str | None = None
    # Who receives the audio of a cloud engine, as people know it ("OpenAI"); None for local engines.
    provider: str | None = None
    # Codes of things a person should know before choosing the engine (``russian_only``,
    # ``heavy_install``, ``unverified_weights``); the setup wizard and the settings page word them.
    notes: list[str] = []


@runtime_checkable
class Engine(Protocol):
    info: EngineInfo

    def available(self) -> tuple[bool, str]:
        """(usable now, reason when not): dependency installed, key present, platform fits."""
        ...

    # Optional, not part of the protocol: ``language_reason(language) -> str | None`` says why the
    # engine will not take a call spoken in ``language`` (None: ``auto``); the pipeline then skips it
    # for that call without loading it (see ``GigaAMEngine``).

    def prepare(self, progress: Progress) -> None:
        """Load or download what ``transcribe`` needs (model weights), reporting through ``progress``."""
        ...

    def transcribe(self, audio: np.ndarray, language: str | None) -> str:
        """Text of one utterance. ``language`` is an ISO code, or None to detect it."""
        ...


def current_platform() -> str:
    """``darwin-arm64``, ``darwin-x86_64``, ``linux-x86_64``, ``windows-amd64`` ..."""
    system = {"darwin": "darwin", "win32": "windows"}.get(sys.platform, sys.platform.rstrip("0123456789"))
    return f"{system}-{platform.machine().lower()}"
