"""Whisper on Apple silicon through MLX (macOS arm64 only)."""

from __future__ import annotations

import threading
from collections.abc import Mapping
from typing import Any

import numpy as np

from pleed import install_method
from pleed.engines import _hf, _whisper, base
from pleed.engines.base import EngineInfo, Progress

__all__ = ["MlxWhisperEngine"]

DEFAULT_MODEL = "mlx-community/whisper-large-v3-turbo"
# A usable snapshot: the config and the weights (``.npz`` in older conversions).
_REQUIRED = (("config.json",), ("weights.safetensors", "weights.npz"))


class MlxWhisperEngine:
    """Options: ``model`` (a Hugging Face repo id or a local directory)."""

    info = EngineInfo(name="mlx-whisper", kind="local", languages="*", platforms=["darwin-arm64"])

    def __init__(self, options: Mapping[str, Any] | None = None) -> None:
        self.model = _whisper.expand_model(str((options or {}).get("model") or DEFAULT_MODEL))
        self._path: str | None = None
        self._lock = threading.Lock()

    def available(self) -> tuple[bool, str]:
        if base.current_platform() != "darwin-arm64":
            return False, "needs Apple Silicon macOS"
        if not _whisper.module_available("mlx_whisper"):
            return False, "mlx-whisper is not installed: " + install_method.install_hint("mlx")
        return True, ""

    def model_cached(self) -> bool:
        return _hf.model_cached(self.model, required=_REQUIRED)

    def prepare(self, progress: Progress) -> None:
        """Download the model if it is missing; the weights load on the first ``transcribe``."""
        self._resolve(progress)

    def _resolve(self, progress: Progress) -> str:
        with self._lock:
            if self._path is None:
                self._path = _hf.fetch(self.model, None, progress, required=_REQUIRED)
            return self._path

    def transcribe(self, audio: np.ndarray, language: str | None) -> str:
        # Not safe for concurrent calls (shared model state): the pipeline is sequential, one job
        # per process.
        if len(audio) == 0:
            return ""
        import mlx_whisper  # the module keeps the loaded model, so it loads once per process

        path = self._resolve(lambda *_: None)
        result = mlx_whisper.transcribe(
            np.ascontiguousarray(audio, dtype=np.float32),
            path_or_hf_repo=path,
            language=language,
            condition_on_previous_text=False,
            temperature=_whisper.TEMPERATURES,
            no_speech_threshold=_whisper.NO_SPEECH_THRESHOLD,
            verbose=None,
        )
        return _whisper.join(
            seg["text"]
            for seg in result.get("segments", [])
            if _whisper.keep_segment(
                seg.get("text", ""),
                no_speech_prob=seg.get("no_speech_prob", 0.0),
                avg_logprob=seg.get("avg_logprob", 0.0),
            )
        )
