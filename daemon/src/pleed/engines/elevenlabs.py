"""ElevenLabs Scribe speech-to-text over REST (httpx, no SDK)."""

from __future__ import annotations

from typing import TYPE_CHECKING

import numpy as np

from pleed.engines._cloud import CloudEngine, wav_bytes
from pleed.engines.base import EngineInfo

if TYPE_CHECKING:
    import httpx

__all__ = ["ElevenLabsEngine"]

DEFAULT_MODEL = "scribe_v3"
URL = "https://api.elevenlabs.io/v1/speech-to-text"


class ElevenLabsEngine(CloudEngine):
    """Options: ``model`` (default ``scribe_v3``; ``scribe_v2`` is the previous generation).
    Sound-event tags like «(laughter)», diarization and timestamps are switched off: the pipeline
    already cuts the call per speaker and times the utterances."""

    info = EngineInfo(
        name="elevenlabs",
        kind="cloud",
        languages="*",
        platforms=["any"],
        needs_key="elevenlabs",
        provider="ElevenLabs",
    )
    DEFAULT_MODEL = DEFAULT_MODEL
    EXTRA = "elevenlabs"

    def _send(
        self, client: httpx.Client, key: str, audio: np.ndarray, language: str | None
    ) -> httpx.Response:
        data = {
            "model_id": self.model,
            "timestamps_granularity": "none",
            "tag_audio_events": "false",
            "diarize": "false",
        }
        if language:
            data["language_code"] = language
        files = {"file": ("audio.wav", wav_bytes(audio), "audio/wav")}
        return client.post(URL, headers={"xi-api-key": key}, data=data, files=files)

    def _text(self, response: httpx.Response) -> str:
        try:
            return str(response.json()["text"]).strip()
        except (ValueError, KeyError, TypeError) as exc:
            raise RuntimeError("elevenlabs: unexpected response body") from exc

    def _error_of(self, response: httpx.Response) -> tuple[str, str]:
        """``{"detail": {"status": "quota_exceeded", "message": "..."}}``, or for a validation
        error ``{"detail": [{"msg": "...", ...}]}``."""
        try:
            detail = response.json()["detail"]
            if isinstance(detail, list):
                return str(detail[0].get("msg") or ""), ""
            if isinstance(detail, dict):
                return str(detail.get("message") or ""), str(detail.get("status") or "")
            return str(detail), ""
        except (ValueError, KeyError, TypeError, IndexError, AttributeError):
            return "", ""

    def _permanent_reason(self, status: int, message: str, code: str) -> str | None:
        if code == "quota_exceeded":  # ElevenLabs answers an empty balance with 401, not 402
            return message or "quota exhausted"
        return super()._permanent_reason(status, message, code)
