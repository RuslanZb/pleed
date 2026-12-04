"""JSON output: the full transcript model as JSON."""

from __future__ import annotations

import json
from collections.abc import Mapping

from pleed.config import OutputSettings
from pleed.model import Transcript
from pleed.outputs.base import display_names, scrub_data

__all__ = ["JsonWriter"]


class JsonWriter:
    ext = "json"

    def render(self, transcript: Transcript, settings: OutputSettings, aliases: Mapping[str, str]) -> str:
        names = display_names(transcript, aliases)
        speakers = [s.model_copy(update={"name": names[s.id]}) for s in transcript.speakers]
        shown = transcript.model_copy(update={"speakers": speakers})
        return json.dumps(scrub_data(shown.model_dump(mode="json")), ensure_ascii=False, indent=2) + "\n"
