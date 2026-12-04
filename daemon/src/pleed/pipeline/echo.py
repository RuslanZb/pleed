"""Bleed filter for the local microphone.

Without headphones the microphone also records the far end coming out of the speakers, and
the echo canceller leaves a quiet residue of it. A mic region is the owner talking only when
it is clearly louder than that residue. Values from the v1 prototype (the owner's own speech
after the platform's gain control sits around RMS 0.04-0.15).
"""

from __future__ import annotations

from collections.abc import Sequence

import numpy as np

__all__ = ["ECHO_MAX_RMS", "ECHO_RATIO", "QUIET_RMS", "is_bleed", "rms"]

QUIET_RMS = 0.004  # below this a mic region is never the owner talking into the call
ECHO_MAX_RMS = 0.012  # at or above this it is never echo
ECHO_RATIO = 5.0  # residual echo is >= 14 dB below the far-end speech that caused it


def rms(x: np.ndarray) -> float:
    return float(np.sqrt((x.astype(np.float64) ** 2).mean())) if len(x) else 0.0


def is_bleed(seg: np.ndarray, far_segs: Sequence[np.ndarray]) -> bool:
    """True when mic region ``seg`` is speaker bleed or near-silence, not the owner.

    ``far_segs`` is the audio of every far-end stream (remote lanes, per-participant tracks)
    over the same wall-clock span as ``seg``.
    """
    level = rms(seg)
    if level < QUIET_RMS:
        return True
    if level >= ECHO_MAX_RMS:
        return False
    far = max((rms(f) for f in far_segs), default=0.0)
    return far > ECHO_RATIO * level
