"""OpenAI speech-to-text over its REST API (httpx, no SDK). The key comes from the keychain."""

from __future__ import annotations

from typing import TYPE_CHECKING

import numpy as np

from pleed.engines._cloud import CloudEngine, wav_bytes
from pleed.engines.base import EngineInfo

if TYPE_CHECKING:
    import httpx

__all__ = ["OpenAIEngine"]

DEFAULT_MODEL = "gpt-4o-transcribe"
URL = "https://api.openai.com/v1/audio/transcriptions"


class OpenAIEngine(CloudEngine):
    """Options: ``model`` (default ``gpt-4o-transcribe``)."""

    info = EngineInfo(
        name="openai", kind="cloud", languages="*", platforms=["any"], needs_key="openai", provider="OpenAI"
    )
    DEFAULT_MODEL = DEFAULT_MODEL
    EXTRA = "openai"

    def _send(
        self, client: httpx.Client, key: str, audio: np.ndarray, language: str | None
    ) -> httpx.Response:
        data = {"model": self.model, "response_format": "json"}
        if language:
            data["language"] = language
        files = {"file": ("audio.wav", wav_bytes(audio), "audio/wav")}
        return client.post(URL, headers={"Authorization": f"Bearer {key}"}, data=data, files=files)

    def _text(self, response: httpx.Response) -> str:
        try:
            return str(response.json()["text"]).strip()
        except (ValueError, KeyError, TypeError) as exc:
            raise RuntimeError("openai: unexpected response body") from exc
