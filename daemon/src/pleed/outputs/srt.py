"""SRT output: numbered cues ``Speaker: text`` with ``HH:MM:SS,mmm`` times (no header, no notices)."""

from __future__ import annotations

from collections.abc import Mapping

from pleed.config import OutputSettings
from pleed.model import Transcript
from pleed.outputs.base import display_names
from pleed.outputs.cues import build_cues, clock

__all__ = ["SrtWriter"]


class SrtWriter:
    ext = "srt"

    def render(self, transcript: Transcript, settings: OutputSettings, aliases: Mapping[str, str]) -> str:
        cues = build_cues(transcript, display_names(transcript, aliases))
        return "\n".join(
            f"{n}\n{clock(c.start_ms, ',')} --> {clock(c.end_ms, ',')}\n{c.speaker}: {c.text}\n"
            for n, c in enumerate(cues, start=1)
        )
