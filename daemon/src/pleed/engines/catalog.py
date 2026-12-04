"""Models the setup wizard and the settings page offer per local engine, with download sizes."""

from __future__ import annotations

from dataclasses import dataclass

__all__ = ["MODELS", "ModelInfo"]


@dataclass(frozen=True)
class ModelInfo:
    value: str  # the ``model`` option
    label: str
    size_mb: int  # download size, measured on Hugging Face
    speed: int  # relative to large-v3 (OpenAI's Whisper table)


# Download sizes in MB (10^6 bytes): the sum of ``siblings[].size`` from
# ``https://huggingface.co/api/models/<repo>?blobs=true`` over the files the engine fetches, measured
# 2026-12-04. mlx-whisper fetches the whole repo (config.json + weights, README, .gitattributes):
#   whisper-small-mlx 481,309,720 · whisper-medium-mlx 1,524,927,044 ·
#   whisper-large-v3-turbo 1,613,979,758 · whisper-large-v3-mlx 3,083,522,487
# faster-whisper fetches config.json, preprocessor_config.json, model.bin, tokenizer.json, vocabulary.*
# from the repo faster_whisper.utils._MODELS names:
#   Systran/faster-whisper-small 486,212,372 · Systran/faster-whisper-medium 1,530,571,735 ·
#   mobiuslabsgmbh (now dropbox-dash)/faster-whisper-large-v3-turbo 1,621,665,983 ·
#   Systran/faster-whisper-large-v3 3,090,835,702
# A progress bar that showed 3.0 GB for whisper-medium counted huggingface_hub 2.x's two byte bars
# twice (fixed in engines/_hf.py), the download itself is 1.5 GB. Speeds from the Whisper README.
MODELS: dict[str, tuple[ModelInfo, ...]] = {
    "mlx-whisper": (
        ModelInfo("mlx-community/whisper-small-mlx", "whisper-small", 481, 4),
        ModelInfo("mlx-community/whisper-medium-mlx", "whisper-medium", 1525, 2),
        ModelInfo("mlx-community/whisper-large-v3-turbo", "whisper-large-v3-turbo", 1614, 8),
        ModelInfo("mlx-community/whisper-large-v3-mlx", "whisper-large-v3", 3084, 1),
    ),
    "faster-whisper": (
        ModelInfo("small", "small", 486, 4),
        ModelInfo("medium", "medium", 1531, 2),
        ModelInfo("large-v3-turbo", "large-v3-turbo", 1622, 8),
        ModelInfo("large-v3", "large-v3", 3091, 1),
    ),
}
