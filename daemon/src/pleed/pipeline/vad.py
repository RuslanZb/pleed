"""Voice activity detection with Silero VAD v5 (ONNX, CPU).

Ported from the v1 prototype with its constants. The model takes 512-sample frames (32 ms at
16 kHz) with a 64-sample context in front and a recurrent state of shape [2, 1, 128]. Speech
regions come from the per-frame probability with hysteresis (on 0.5, off 0.35), a minimum
speech length, a hang time that bridges short pauses and padding on both sides.

A long stream is fed block by block (``speech_regions_blocks``): the recurrent state and the
frame remainder carry across blocks, so memory holds one block of audio and one float per
frame however long the call was.

``onnxruntime`` is imported on first use; the model file ships as package data
(MIT, from snakers4/silero-vad v5, see the daemon README).
"""

from __future__ import annotations

import functools
from collections.abc import Iterable
from pathlib import Path
from typing import Any

import numpy as np

__all__ = [
    "BLOCK_SAMPLES",
    "FRAME",
    "HANG_S",
    "MIN_SPEECH_S",
    "OFF",
    "ON",
    "PAD_S",
    "SR",
    "regions_from_probs",
    "speech_probs",
    "speech_probs_blocks",
    "speech_regions",
    "speech_regions_blocks",
]

SR = 16_000
FRAME = 512
CONTEXT = 64
ON, OFF = 0.5, 0.35  # hysteresis on the speech probability
MIN_SPEECH_S, HANG_S, PAD_S = 0.25, 0.4, 0.15
BLOCK_SAMPLES = FRAME * 1875  # 60 s: the block size callers should feed
MODEL_PATH = Path(__file__).resolve().parent.parent / "models" / "silero_vad.onnx"


@functools.cache
def _get_session() -> Any:
    import onnxruntime  # heavy: keep out of import time

    opts = onnxruntime.SessionOptions()
    opts.inter_op_num_threads = opts.intra_op_num_threads = 1
    return onnxruntime.InferenceSession(
        str(MODEL_PATH), sess_options=opts, providers=["CPUExecutionProvider"]
    )


def speech_probs_blocks(blocks: Iterable[np.ndarray]) -> np.ndarray:
    """Speech probability of every complete 512-sample frame of the concatenated ``blocks``.

    Blocks may have any length; a remainder shorter than a frame waits for the next block and
    is dropped at the very end (as in v1).
    """
    sess = _get_session()
    state = np.zeros((2, 1, 128), np.float32)
    ctx = np.zeros((1, CONTEXT), np.float32)
    sr = np.array(SR, dtype=np.int64)
    carry = np.zeros(0, np.float32)
    out: list[float] = []
    for block in blocks:
        x = np.concatenate([carry, block]) if len(carry) else block
        n = len(x) // FRAME
        for i in range(n):
            chunk = np.concatenate([ctx, x[i * FRAME : (i + 1) * FRAME][None, :]], axis=1).astype(np.float32)
            p, state = sess.run(None, {"input": chunk, "state": state, "sr": sr})
            out.append(float(p[0][0]))
            ctx = chunk[:, -CONTEXT:]
        carry = x[n * FRAME :]
    return np.array(out, np.float32)


def speech_probs(x: np.ndarray) -> np.ndarray:
    """Silero speech probability per 512-sample (32 ms) frame of 16 kHz audio."""
    return speech_probs_blocks([x])


def regions_from_probs(p: np.ndarray) -> list[tuple[int, int]]:
    """Speech sample ranges ``[(i0, i1)]`` from frame probabilities (noise, coughs, typing and
    silence are dropped)."""
    if len(p) < 4:
        return []
    hang = int(HANG_S * SR / FRAME)
    min_frames = int(MIN_SPEECH_S * SR / FRAME)
    pad = int(PAD_S * SR / FRAME)
    regions: list[tuple[int, int]] = []
    i, n = 0, len(p)
    while i < n:
        if p[i] >= ON:
            j, quiet = i, 0
            while j < n and quiet <= hang:
                quiet = 0 if p[j] >= OFF else quiet + 1
                j += 1
            end = j - quiet
            if end - i >= min_frames:
                regions.append((max(0, i - pad) * FRAME, min(n, end + pad) * FRAME))
            i = j
        else:
            i += 1
    return regions


def speech_regions_blocks(blocks: Iterable[np.ndarray]) -> list[tuple[int, int]]:
    """Speech sample ranges (relative to the start of the first block) of a streamed signal."""
    return regions_from_probs(speech_probs_blocks(blocks))


def speech_regions(x: np.ndarray) -> list[tuple[int, int]]:
    """Speech sample ranges ``[(i0, i1)]`` of 16 kHz audio."""
    return speech_regions_blocks([x])
