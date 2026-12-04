"""WebVTT output: a ``WEBVTT`` header, then one cue per segment with a ``<v Speaker>`` voice tag."""

from __future__ import annotations

from collections.abc import Mapping

from pleed.config import OutputSettings
from pleed.model import Transcript
from pleed.outputs.base import display_names
from pleed.outputs.cues import build_cues, clock

__all__ = ["VttWriter"]


def _escape(text: str) -> str:
    """WebVTT text and voice names: ``&``, ``<`` and ``>`` are markup (``>`` also ends the tag)."""
    return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


class VttWriter:
    ext = "vtt"

    def render(self, transcript: Transcript, settings: OutputSettings, aliases: Mapping[str, str]) -> str:
        cues = build_cues(transcript, display_names(transcript, aliases))
        body = "\n".join(
            f"{clock(c.start_ms, '.')} --> {clock(c.end_ms, '.')}\n"
            f"<v {_escape(c.speaker)}>{_escape(c.text)}\n"
            for c in cues
        )
        return "WEBVTT\n" + ("\n" + body if body else "")
