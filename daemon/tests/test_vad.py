"""Silero VAD on a committed synthetic TTS clip (1 s lead-in, speech from 1.0 s to about 4.0 s)."""

from __future__ import annotations

import numpy as np
import pytest
from synth import load_speech_clip

from pleed.pipeline import vad

SR = 16_000


@pytest.fixture(scope="module")
def clip() -> np.ndarray:
    return load_speech_clip()


def test_vad_finds_speech_in_fixture(clip):
    regions = vad.speech_regions(clip)
    assert regions, "no speech found in the clip"
    pad_s = vad.PAD_S
    for i0, i1 in regions:
        assert 1.0 - pad_s - 0.05 <= i0 / SR
        assert i1 / SR <= 5.0
    assert regions[0][0] / SR < 1.5  # the sentence starts right after the lead-in
    assert max(i1 for _, i1 in regions) / SR > 3.5  # and its end is not cut off


def test_silence_and_noise_have_no_speech():
    assert vad.speech_regions(np.zeros(5 * SR, np.float32)) == []
    noise = np.random.default_rng(1).normal(0, 0.003, 5 * SR).astype(np.float32)
    assert vad.speech_regions(noise) == []
    assert vad.speech_regions(np.zeros(100, np.float32)) == []  # shorter than a few frames


def test_constants_are_the_v1_values():
    assert (vad.ON, vad.OFF) == (0.5, 0.35)
    assert (vad.MIN_SPEECH_S, vad.HANG_S, vad.PAD_S) == (0.25, 0.4, 0.15)


def test_blocks_give_the_same_regions_as_the_whole_signal(clip):
    """Streaming a long stream block by block carries the model state across block edges."""
    whole = vad.speech_regions(clip)
    for size in (512 * 7, 1000, 512 * 50 + 3):
        blocks = [clip[i : i + size] for i in range(0, len(clip), size)]
        assert vad.speech_regions_blocks(blocks) == whole
