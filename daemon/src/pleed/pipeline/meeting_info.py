"""Pipeline stage: the calendar event of the call, from the local calendar cache only.

Never touches the network and never fails the run: without calendars, without a cache, or on any
error the call simply keeps its page title. A match is saved in the session directory
(``calendar.json``) so a later re-run keeps it when the call has fallen out of every cache's window
(the cache covers two days back); inside a window the fresh lookup wins (a renamed event, a removed
calendar).
"""

from __future__ import annotations

import json
import logging
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from pleed.calendar import cache, match
from pleed.calendar.feeds import agenda_of
from pleed.config import Settings
from pleed.model import CalendarInfo
from pleed.outputs.base import atomic_replace

__all__ = ["SAVED_MATCH", "lookup"]

log = logging.getLogger("pleed.pipeline")

SAVED_MATCH = "calendar.json"
AGENDA_CHARS = 2000


def _stored_meta(session_dir: Path) -> dict[str, Any]:
    try:
        meta = json.loads((session_dir / "session.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return meta if isinstance(meta, dict) else {}


def _saved(session_dir: Path) -> CalendarInfo | None:
    try:
        return CalendarInfo.model_validate_json((session_dir / SAVED_MATCH).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def _lookup(session_dir: Path, call: Mapping[str, Any], settings: Settings) -> CalendarInfo | None:
    enabled = {c.id: c for c in settings.calendars if c.enabled}
    if not enabled:
        return None
    caches = [c for c in (cache.load(cid) for cid in enabled) if c is not None]
    stored = _stored_meta(session_dir)
    meta = {
        # The store follows a meeting code that arrived after session_start.
        "meeting_code": call.get("meeting_code") or stored.get("meeting_code") or "",
        "platform": call.get("platform") or stored.get("platform"),
        "started_at": call.get("started_at"),
        "ended_at": call.get("ended_at") or stored.get("ended_at"),
    }
    found = match.find(meta, [e for c in caches for e in c.events])
    if found is None:
        start = meta["started_at"]
        covered = isinstance(start, int | float) and any(c.covers(start) for c in caches)
        return None if covered else _saved(session_dir)
    event = found.event
    info = CalendarInfo(
        label=enabled[event.calendar_id].label or event.calendar_id,
        event_title=event.title,
        invitees=list(event.invitees),
        agenda=agenda_of(event.description)[:AGENDA_CHARS],
    )
    log.info("calendar: matched by %s to an event of calendar %s", found.how, event.calendar_id)
    try:
        atomic_replace(session_dir / SAVED_MATCH, info.model_dump_json().encode("utf-8"))
    except OSError:
        log.warning("could not save the calendar match in %s", session_dir.name)
    return info


def lookup(session_dir: Path, call: Mapping[str, Any], settings: Settings) -> CalendarInfo | None:
    """The calendar event of the call (``meeting_code``, ``started_at``, ``ended_at`` in epoch ms), or
    None. Reads only the local cache and the session directory."""
    if not settings.calendars:
        return None
    try:
        return _lookup(Path(session_dir), call, settings)
    except Exception:
        log.warning("calendar lookup failed; the page title is kept", exc_info=True)
        return None
