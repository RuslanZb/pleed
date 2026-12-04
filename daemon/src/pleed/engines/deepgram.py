"""Deepgram pre-recorded speech-to-text over REST (httpx, no SDK): the WAV is the request body."""

from __future__ import annotations

from typing import TYPE_CHECKING

import numpy as np

from pleed.engines._cloud import CloudEngine, wav_bytes
from pleed.engines.base import EngineInfo

if TYPE_CHECKING:
    import httpx

__all__ = ["DeepgramEngine"]

DEFAULT_MODEL = "nova-3"
URL = "https://api.deepgram.com/v1/listen"


class DeepgramEngine(CloudEngine):
    """Options: ``model`` (default ``nova-3``; the API's own default is the much older ``base``).
    With no language given, Deepgram detects it."""

    info = EngineInfo(
        name="deepgram",
        kind="cloud",
        languages="*",
        platforms=["any"],
        needs_key="deepgram",
        provider="Deepgram",
    )
    DEFAULT_MODEL = DEFAULT_MODEL
    EXTRA = "deepgram"

    def _send(
        self, client: httpx.Client, key: str, audio: np.ndarray, language: str | None
    ) -> httpx.Response:
        params = {"model": self.model, "smart_format": "true"}
        params.update({"language": language} if language else {"detect_language": "true"})
        headers = {"Authorization": f"Token {key}", "Content-Type": "audio/wav"}
        return client.post(URL, params=params, headers=headers, content=wav_bytes(audio))

    def _text(self, response: httpx.Response) -> str:
        try:
            channels = response.json()["results"]["channels"]
            return str(channels[0]["alternatives"][0]["transcript"]).strip() if channels else ""
        except (ValueError, KeyError, TypeError, IndexError) as exc:
            raise RuntimeError("deepgram: unexpected response body") from exc

    def _error_of(self, response: httpx.Response) -> tuple[str, str]:
        """``{"err_code": "INVALID_AUTH", "err_msg": "...", "request_id": "..."}``."""
        try:
            body = response.json()
            return str(body.get("err_msg") or ""), str(body.get("err_code") or "")
        except (ValueError, AttributeError):
            return "", ""

    def _permanent_reason(self, status: int, message: str, code: str) -> str | None:
        if code == "INSUFFICIENT_PERMISSIONS":  # the key is fine, the project lacks the model or feature
            return message or "the project has no access to this model"
        return super()._permanent_reason(status, message, code)
