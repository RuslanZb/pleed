"""What SRT and VTT share: one cue per segment, in start order, with a speaker name and a clock."""

from __future__ import annotations

from collections.abc import Mapping
from typing import NamedTuple

from pleed.model import Transcript

__all__ = ["Cue", "build_cues", "clock", "hms"]


class Cue(NamedTuple):
    start_ms: int
    end_ms: int
    speaker: str  # display name after aliases; an unattributed segment keeps its speaker id
    text: str  # one line of text


def build_cues(transcript: Transcript, names: Mapping[str, str]) -> list[Cue]:
    """Segments as cues. Overlaps between speakers stay separate cues. The sort is stable and by
    start only, so the segments of one speaker never change their order. Blank text is dropped.
    A cue lasts at least 1 ms (WebVTT needs end > start, and players never show a zero-length cue)."""
    cues: list[Cue] = []
    for seg in sorted(transcript.segments, key=lambda s: s.start_ms):
        text = " ".join(seg.text.split())  # a blank line would end an SRT cue
        if not text:
            continue
        start = max(seg.start_ms, 0)
        cues.append(Cue(start, max(seg.end_ms, start + 1), names.get(seg.speaker_id, seg.speaker_id), text))
    return cues


def hms(ms: int) -> str:
    """``HH:MM:SS`` (whole seconds, rounded down); hours grow past two digits if needed."""
    seconds = max(ms, 0) // 1000
    return f"{seconds // 3600:02d}:{seconds % 3600 // 60:02d}:{seconds % 60:02d}"


def clock(ms: int, millis_sep: str) -> str:
    """``HH:MM:SS<sep>mmm`` (``,`` for SRT, ``.`` for VTT)."""
    return f"{hms(ms)}{millis_sep}{max(ms, 0) % 1000:03d}"
