"""Transcript data model shared by the pipeline, the engines and the outputs."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field

__all__ = ["Attribution", "CalendarInfo", "Segment", "Speaker", "Transcript"]

# How a speaker was told apart from the others (never from the voice):
#   stream      the speaker has a stream of their own (microphone, per-participant track)
#   signal      the speaker was picked out of a shared stream by the platform's activity signal
#   mixed       the speaker was cut out of a mixed lane (a server mix of several people) by the
#               platform's speaking signal
#   overlap     the speaking signal named several people at once on a mixed lane; the speaker is
#               that group, never split by voice
#   unresolved  an activity source the platform never mapped to a participant, or mixed-lane
#               speech the signal names nobody for
Attribution = Literal["stream", "signal", "mixed", "overlap", "unresolved"]


class Segment(BaseModel):
    speaker_id: str
    start_ms: int
    end_ms: int
    text: str


class Speaker(BaseModel):
    id: str
    name: str | None = None
    is_self: bool = False
    attribution: Attribution = "unresolved"
    # An overlap speaker (several people named at once on a mixed lane): the participant ids it lists,
    # in order. Empty for everyone else.
    members: list[str] = Field(default_factory=list)


class CalendarInfo(BaseModel):
    """The calendar event the call was matched to. Invitees are who was invited, never speakers:
    a speaker is named only by the platform, never by the calendar."""

    label: str  # the calendar's label in the settings
    event_title: str
    invitees: list[str] = Field(default_factory=list)
    agenda: str = ""


class Transcript(BaseModel):
    session_id: str
    platform: str
    title: str
    meeting_code: str
    started_at: int  # epoch ms, client clock
    ended_at: int | None = None
    incomplete: bool = False
    language: str | None = None
    engine: str = ""
    model: str = ""
    speakers: list[Speaker] = Field(default_factory=list)
    segments: list[Segment] = Field(default_factory=list)
    # Share of speech time (0..1) that belongs to a speaker with a resolved name.
    coverage: float = 0.0
    stats: dict[str, Any] = Field(default_factory=dict)
    # Set when a calendar event matched the call; ``title`` is then the event's title.
    calendar: CalendarInfo | None = None
