"""Mic regions that are speaker bleed or near-silence are not the owner talking."""

from __future__ import annotations

import numpy as np

from pleed.pipeline import echo


def tone(rms: float, n: int = 16_000) -> np.ndarray:
    """A sine whose RMS is ``rms``."""
    t = np.arange(n) / 16_000
    return (rms * np.sqrt(2) * np.sin(2 * np.pi * 220 * t)).astype(np.float32)


def test_constants_are_the_v1_values():
    assert (echo.QUIET_RMS, echo.ECHO_MAX_RMS, echo.ECHO_RATIO) == (0.004, 0.012, 5.0)


def test_bleed_dropped_when_far_louder():
    assert echo.is_bleed(tone(0.008), [tone(0.1)])  # 22 dB below the far end: residual echo
    assert echo.is_bleed(tone(0.008), [tone(0.001), tone(0.1)])  # the loudest far stream counts


def test_own_speech_kept_when_loud():
    assert not echo.is_bleed(tone(0.05), [tone(0.5)])  # loud mic speech is never echo
    assert not echo.is_bleed(tone(0.0125), [tone(1.0)])  # just above the boundary is "loud"


def test_quiet_mic_is_dropped_even_with_nobody_else_talking():
    assert echo.is_bleed(tone(0.002), [])
    assert echo.is_bleed(np.zeros(8000, np.float32), [tone(0.0)])


def test_middle_level_kept_unless_far_end_dominates():
    assert not echo.is_bleed(tone(0.008), [])  # no far end at all
    assert not echo.is_bleed(tone(0.008), [tone(0.02)])  # far end less than 5x louder
    assert echo.is_bleed(tone(0.008), [tone(0.05)])  # more than 5x louder


def test_rms_of_empty_is_zero():
    assert echo.rms(np.zeros(0, np.float32)) == 0.0
