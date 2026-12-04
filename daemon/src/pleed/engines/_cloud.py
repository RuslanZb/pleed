"""What the cloud engines share: the WAV upload, the retry loop and the error taxonomy.

A provider subclasses :class:`CloudEngine` and says only what is its own: the request
(``_send``), how to read the answer (``_text``) and how its errors look (``_error_of``,
``_permanent_reason``). Keys come from the keychain under the engine's name.
"""

from __future__ import annotations

import contextlib
import io
import logging
import math
import time
import wave
from collections.abc import Mapping
from typing import TYPE_CHECKING, Any

import numpy as np

from pleed import install_method, secrets
from pleed.engines import _whisper
from pleed.engines.base import PermanentEngineError, Progress

if TYPE_CHECKING:
    import httpx

    from pleed.engines.base import EngineInfo

__all__ = ["CloudEngine", "mentions_missing_model", "wav_bytes"]

TIMEOUT_S = 60.0
TRIES = 3
BACKOFF_S = (1.0, 2.0, 4.0)  # before the second, third (and any later) try
RETRY_AFTER_CAP_S = 10.0
SAMPLE_RATE = 16_000
RETRYABLE_STATUS = frozenset({408, 425, 429})


def wav_bytes(audio: np.ndarray) -> bytes:
    """16 kHz mono 16-bit WAV of float samples in -1..1 (louder samples are clipped)."""
    pcm = (np.clip(audio, -1.0, 1.0) * 32768.0).clip(-32768, 32767).astype("<i2")
    out = io.BytesIO()
    with wave.open(out, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SAMPLE_RATE)
        w.writeframes(pcm.tobytes())
    return out.getvalue()


def mentions_missing_model(message: str) -> bool:
    lowered = message.lower()
    return "model" in lowered and ("does not exist" in lowered or "not found" in lowered)


def _retry_delay(response: httpx.Response | None, attempt: int) -> float:
    """Seconds to wait before the next try: ``Retry-After`` when it is a finite number, else the
    backoff table; never more than the cap."""
    delay = BACKOFF_S[min(attempt, len(BACKOFF_S) - 1)]
    after = response.headers.get("retry-after") if response is not None else None
    if after:
        with contextlib.suppress(ValueError):
            if math.isfinite(value := float(after)):
                delay = value
    return min(max(delay, 0.0), RETRY_AFTER_CAP_S)


class CloudEngine:
    """Base of the REST engines. Subclasses set ``info`` (``cloud``, ``provider`` and ``needs_key``
    included), ``DEFAULT_MODEL`` and, for the install hint, ``EXTRA``; they implement ``_send`` and
    ``_text``."""

    info: EngineInfo
    DEFAULT_MODEL = ""
    EXTRA = ""  # the pleed extra named by the install hint when httpx is missing

    def __init__(self, options: Mapping[str, Any] | None = None) -> None:
        self.model = str((options or {}).get("model") or self.DEFAULT_MODEL)
        self._key: str | None = None
        self._client: httpx.Client | None = None
        self._log = logging.getLogger(f"pleed.engines.{self.info.name}")
        # Test seams: a transport that replaces the network, and the sleep between tries.
        self._transport: httpx.BaseTransport | None = None
        self._sleep = time.sleep

    # ---- the engine protocol

    @property
    def _no_key(self) -> str:
        return f"no API key: run pleed engines key {self.info.name}"

    def available(self) -> tuple[bool, str]:
        if not _whisper.module_available("httpx"):
            return False, "httpx is not installed: " + install_method.install_hint(self.EXTRA)
        stored = secrets.stored(self.info.name)
        if stored is None:
            return (
                False,
                "the system keychain cannot be read (locked, or no keyring backend): the API key is unknown",
            )
        if not stored:
            return False, self._no_key
        return True, ""

    def prepare(self, progress: Progress) -> None:
        self._api_key()
        progress(None, None, f"{self.info.provider} API key found")

    def transcribe(self, audio: np.ndarray, language: str | None) -> str:
        import httpx

        if len(audio) == 0:
            return ""
        key = self._api_key()
        name = self.info.name
        failure = ""
        for attempt in range(TRIES):
            response: httpx.Response | None = None
            try:
                response = self._send(self._http(), key, audio, language)
            except httpx.TransportError as exc:  # timeouts, refused or dropped connections
                failure = f"{name}: {type(exc).__name__}"
            else:
                if response.status_code == 200:
                    return self._text(response)
                self._raise_unless_retryable(response)
                failure = f"{name}: HTTP {response.status_code}"
            if attempt < TRIES - 1:
                delay = _retry_delay(response, attempt)
                self._log.warning("%s, retrying in %.0f s (try %d of %d)", failure, delay, attempt + 2, TRIES)
                self._sleep(delay)
        raise RuntimeError(f"{failure} after {TRIES} tries")

    # ---- what a provider supplies

    def _send(
        self, client: httpx.Client, key: str, audio: np.ndarray, language: str | None
    ) -> httpx.Response:
        raise NotImplementedError

    def _text(self, response: httpx.Response) -> str:
        """Text of a 200 answer; a ``RuntimeError`` for a body that is not what the API documents."""
        raise NotImplementedError

    def _error_of(self, response: httpx.Response) -> tuple[str, str]:
        """(message, code) from an error body (OpenAI's shape by default); empty strings if none."""
        try:
            error = response.json()["error"]
            return str(error.get("message") or ""), str(error.get("code") or "")
        except (ValueError, KeyError, TypeError, AttributeError):
            return "", ""

    def _permanent_reason(self, status: int, message: str, code: str) -> str | None:
        """Why no later call can work (key, quota, model), or None. Providers extend this."""
        if status in (401, 403):
            return "API key rejected"
        if status == 402 or (status == 429 and code == "insufficient_quota"):
            return message or "quota exhausted"
        if status == 404 and (code == "model_not_found" or mentions_missing_model(message)):
            return message or f"HTTP {status}"
        return None

    # ---- shared plumbing

    def _api_key(self) -> str:
        if self._key is None:
            self._key = secrets.get(self.info.name)
            if not self._key:
                raise PermanentEngineError(self._no_key)
        return self._key

    def _http(self) -> httpx.Client:
        if self._client is None:
            import httpx

            self._client = httpx.Client(timeout=TIMEOUT_S, transport=self._transport)
        return self._client

    def _raise_unless_retryable(self, response: httpx.Response) -> None:
        """Returns for 408, 425, 429 and 5xx (worth another try). Raises for the rest: a
        ``PermanentEngineError`` when no later call can work (key, quota, model), a plain
        ``RuntimeError`` with the API's message when only this call is bad (the pipeline
        demotes an engine that fails three utterances in a row)."""
        status = response.status_code
        message, code = self._error_of(response)
        name = self.info.name
        message = self._scrub(message)  # a provider may echo the key it rejected
        if (reason := self._permanent_reason(status, message, code)) is not None:
            raise PermanentEngineError(f"{name}: {reason}")
        if status in RETRYABLE_STATUS or status >= 500:
            return
        raise RuntimeError(f"{name}: {message or f'HTTP {status}'}")

    def _scrub(self, text: str) -> str:
        return text.replace(self._key, "***") if self._key else text
