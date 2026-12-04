"""Groq's hosted Whisper over its OpenAI-compatible REST API (httpx, no SDK)."""

from __future__ import annotations

import re
from typing import TYPE_CHECKING

import numpy as np

from pleed.engines import _whisper
from pleed.engines._cloud import CloudEngine, wav_bytes
from pleed.engines.base import EngineInfo

if TYPE_CHECKING:
    import httpx

__all__ = ["GroqEngine"]

DEFAULT_MODEL = "whisper-large-v3-turbo"
URL = "https://api.groq.com/openai/v1/audio/transcriptions"
# Groq names its per-day limits ASD (audio seconds), RPD (requests) and TPD (tokens); the 429 message
# says which one was hit. A per-day limit does not clear within a run, a per-minute one does.
_DAILY_LIMIT = re.compile(r"\b(per day|daily|asd|aspd|rpd|tpd)\b", re.IGNORECASE)


class GroqEngine(CloudEngine):
    """Options: ``model`` (default ``whisper-large-v3-turbo``; ``whisper-large-v3`` is the slower,
    more accurate one). The segments of ``verbose_json`` go through the same non-speech gate as the
    local Whisper engines, so silence is not turned into a hallucinated sentence."""

    info = EngineInfo(
        name="groq", kind="cloud", languages="*", platforms=["any"], needs_key="groq", provider="Groq"
    )
    DEFAULT_MODEL = DEFAULT_MODEL
    EXTRA = "groq"

    def _send(
        self, client: httpx.Client, key: str, audio: np.ndarray, language: str | None
    ) -> httpx.Response:
        data = {"model": self.model, "response_format": "verbose_json", "temperature": "0"}
        if language:
            data["language"] = language
        files = {"file": ("audio.wav", wav_bytes(audio), "audio/wav")}
        return client.post(URL, headers={"Authorization": f"Bearer {key}"}, data=data, files=files)

    def _text(self, response: httpx.Response) -> str:
        try:
            body = response.json()
            segments = body.get("segments")
            if not segments:
                return str(body["text"]).strip()
            return _whisper.join(
                str(seg["text"])
                for seg in segments
                if _whisper.keep_segment(
                    str(seg["text"]),
                    no_speech_prob=float(seg.get("no_speech_prob", 0.0)),
                    avg_logprob=float(seg.get("avg_logprob", 0.0)),
                )
            )
        except (ValueError, KeyError, TypeError, AttributeError) as exc:
            raise RuntimeError("groq: unexpected response body") from exc

    def _permanent_reason(self, status: int, message: str, code: str) -> str | None:
        if status == 400 and code == "model_decommissioned":
            return message or "model decommissioned"
        if status == 429 and _DAILY_LIMIT.search(message):
            return message
        return super()._permanent_reason(status, message, code)
