"""Plain-text output: a short header, then ``[HH:MM:SS] Speaker: text`` per run of speech."""

from __future__ import annotations

from collections.abc import Mapping

from pleed.config import OutputSettings
from pleed.model import Transcript
from pleed.outputs.base import display_names
from pleed.outputs.markdown import build_blocks, build_meta

__all__ = ["TxtWriter"]

# Header labels in the transcript's language (as ``Участник N`` and the untitled title already are).
_LABELS = {
    "en": {
        "date": "Date",
        "duration": "Duration",
        "participants": "Participants",
        "incomplete": "Incomplete",
        "calendar": "Calendar",
        "invitees": "Invitees",
        "agenda": "Agenda",
    },
    "ru": {
        "date": "Дата",
        "duration": "Длительность",
        "participants": "Участники",
        "incomplete": "Неполная",
        "calendar": "Календарь",
        "invitees": "Приглашённые",
        "agenda": "Повестка",
    },
}


class TxtWriter:
    ext = "txt"

    def render(self, transcript: Transcript, settings: OutputSettings, aliases: Mapping[str, str]) -> str:
        names = display_names(transcript, aliases)
        meta = build_meta(transcript, names)
        label = _LABELS["ru" if (transcript.language or "").lower().startswith("ru") else "en"]
        header = [
            meta["title"],
            f"{label['date']}: {meta['date'].isoformat()}",
            f"{label['duration']}: {meta['duration']}",
        ]
        if meta["participants"]:
            header.append(f"{label['participants']}: {', '.join(meta['participants'])}")
        if meta["incomplete"]:  # the same flag the Markdown frontmatter carries
            header.append(f"{label['incomplete']}: true")
        calendar = meta["calendar"]
        if calendar:  # invitees are who was invited, not who spoke
            header.append(f"{label['calendar']}: {calendar['label']}")
            if calendar["invitees"]:
                header.append(f"{label['invitees']}: {', '.join(calendar['invitees'])}")
            if calendar["agenda"]:
                header.append(f"{label['agenda']}: {' '.join(calendar['agenda'].split())}")
        lines = [f"[{b['start']}] {b['name']}: {b['text']}" for b in build_blocks(transcript, names)]
        return "\n".join(header) + "\n" + ("\n" + "\n".join(lines) + "\n" if lines else "")
