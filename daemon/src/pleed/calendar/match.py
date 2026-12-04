"""Which calendar event a call was: by its meeting link first, by time otherwise.

1. Link: an event whose ``LOCATION``, ``DESCRIPTION``, ``URL`` or ``X-GOOGLE-CONFERENCE`` carries the
   call's meeting code wins. A recurring meeting carries the same link on every instance, so among
   linked events the one overlapping the call most is taken, else the nearest within
   ``LINK_SLACK_MS`` (joined early or ran late).
2. Time: the events (all-day ones excluded) that overlap the call by at least half its duration or by
   at least ten minutes. Exactly one → that one; none or several → no match (a wrong title is worse
   than none). A call with a meeting code skips events whose own link on the call's platform names
   another meeting (an ad-hoc call during a booked slot is not that meeting).

The same instance seen in two calendars (an invite in both) counts once.
"""

from __future__ import annotations

import re
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Literal

from pleed.calendar.cache import CachedEvent

__all__ = ["LINK_SLACK_MS", "MIN_OVERLAP_MS", "Match", "find", "has_call_link", "meeting_codes"]

MIN_OVERLAP_MS = 10 * 60 * 1000
LINK_SLACK_MS = 2 * 3600 * 1000
# A recognised call link and the meeting code in it (group 1; None when the link names no code).
_CALL_LINKS: dict[str, re.Pattern[str]] = {
    "meet": re.compile(r"meet\.google\.com/([a-z]{3}-[a-z]{4}-[a-z]{3})\b", re.IGNORECASE),
    "zoom": re.compile(r"(?:[\w-]+\.)?zoom\.us/(?:j|w|my)/([\w.-]+)", re.IGNORECASE),
    "telemost": re.compile(r"telemost\.(?:360\.)?yandex\.(?:ru|com)/j/(\d+)", re.IGNORECASE),
    "discord": re.compile(
        r"(?:discord(?:app)?\.com/(?:channels|invite)|discord\.gg)/([\w/]+)", re.IGNORECASE
    ),
    "teams": re.compile(
        r"teams\.(?:microsoft|live)\.com/(?:l/meetup-join|meet)/([^\s\"'<>]+)", re.IGNORECASE
    ),
}


@dataclass(frozen=True)
class Match:
    event: CachedEvent
    how: Literal["link", "time"]


def _norm(code: str) -> str:
    return re.sub(r"[^a-z0-9]", "", code.lower())


def _text(event: CachedEvent) -> str:
    return "\n".join((event.location, event.description, event.url, event.conference))


def meeting_codes(text: str) -> set[str]:
    """Normalised meeting codes of the recognised call links in ``text``."""
    return {_norm(m.group(1)) for pattern in _CALL_LINKS.values() for m in pattern.finditer(text)}


def _links_elsewhere(event: CachedEvent, code: str, platform: str | None) -> bool:
    """The event links a call on ``platform`` (any platform when unknown) and none of those links is
    the call's own ``code``."""
    patterns = [_CALL_LINKS[platform]] if platform in _CALL_LINKS else list(_CALL_LINKS.values())
    text = _text(event)
    codes = {_norm(m.group(1)) for pattern in patterns for m in pattern.finditer(text)}
    return bool(codes) and _norm(code) not in codes


def has_call_link(event: CachedEvent) -> bool:
    text = _text(event)
    return any(pattern.search(text) for pattern in _CALL_LINKS.values())


def _carries(event: CachedEvent, code: str) -> bool:
    norm = _norm(code)
    if len(norm) < 6:  # too short to tell one call from another
        return False
    text = _text(event)
    if norm in meeting_codes(text):
        return True
    # The bare code in the text (a dial-in note, a pasted code): only as a whole word.
    return re.search(rf"(?<![a-z0-9]){re.escape(code.lower())}(?![a-z0-9])", text.lower()) is not None


def _overlap(event: CachedEvent, start: int, end: int) -> int:
    return max(0, min(event.end_ms, end) - max(event.start_ms, start))


def _gap(event: CachedEvent, start: int, end: int) -> int:
    return max(0, event.start_ms - end, start - event.end_ms)


def _unique(events: Iterable[CachedEvent]) -> list[CachedEvent]:
    seen: dict[tuple[str, int], CachedEvent] = {}
    for event in events:
        seen.setdefault(event.key, event)
    return list(seen.values())


def _times(session_meta: Mapping[str, Any]) -> tuple[int, int] | None:
    start = session_meta.get("started_at")
    if not isinstance(start, int | float) or start <= 0 or start == float("inf"):
        return None
    end = session_meta.get("ended_at")
    end = end if isinstance(end, int | float) and end >= start else start
    return int(start), int(end)


def find(session_meta: Mapping[str, Any], events: Sequence[CachedEvent]) -> Match | None:
    """The event of the call described by ``session_meta`` (``meeting_code``, ``platform``,
    ``started_at`` and ``ended_at`` in epoch ms), or None."""
    times = _times(session_meta)
    if times is None:
        return None
    start, end = times
    timed = _unique(e for e in events if not e.all_day)

    code = str(session_meta.get("meeting_code") or "").strip()
    if code:
        linked = [e for e in timed if _carries(e, code)]
        overlapping = [e for e in linked if _overlap(e, start, end) > 0]
        if overlapping:
            return Match(max(overlapping, key=lambda e: _overlap(e, start, end)), "link")
        near = [e for e in linked if _gap(e, start, end) <= LINK_SLACK_MS]
        if near:
            return Match(min(near, key=lambda e: _gap(e, start, end)), "link")

        platform = session_meta.get("platform")
        timed = [
            e for e in timed if not _links_elsewhere(e, code, platform if isinstance(platform, str) else None)
        ]

    duration = end - start
    needed = min(MIN_OVERLAP_MS, duration / 2) if duration > 0 else 0
    candidates = [e for e in timed if (o := _overlap(e, start, end)) > 0 and o >= needed]
    if duration == 0:  # a call without a known end: the events running at its start
        candidates = [e for e in timed if e.start_ms <= start < e.end_ms]
    if len(candidates) == 1:
        return Match(candidates[0], "time")
    return None
