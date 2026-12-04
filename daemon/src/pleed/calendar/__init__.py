"""Meeting titles from the user's calendars, read through their secret iCal addresses.

A calendar is a ``[[calendars]]`` entry in the settings (``id``, ``label``, ``self_emails``,
``enabled``) plus its address in the OS keychain as ``calendar:<id>``. The daemon syncs every enabled
calendar every ``REFRESH_INTERVAL_S`` (and on demand: ``test``) into a local cache
(``pleed.calendar.cache``); the pipeline reads only that cache, never the network. A failed sync
keeps the last good events and records the error, which ``doctor`` and the settings page show.

This module is the one place that adds, removes, syncs and describes calendars, for the API and the
CLI alike. Nothing it returns or logs contains an address: at most ``feeds.url_hint``.
"""

from __future__ import annotations

import logging
import re
import threading
from collections.abc import Callable, Iterable
from datetime import UTC, datetime
from typing import Any

import httpx
from keyring.errors import KeyringError

from pleed import config, secrets
from pleed.calendar import cache, feeds
from pleed.calendar.cache import CachedEvent, CalendarCache
from pleed.calendar.feeds import FeedError
from pleed.calendar.match import has_call_link
from pleed.config import CalendarSettings, Settings

__all__ = [
    "REFRESH_INTERVAL_S",
    "CalendarError",
    "FeedError",
    "add",
    "describe",
    "find",
    "fix_for",
    "fix_kind",
    "remove",
    "report",
    "secret_name",
    "start_refresher",
    "sync",
    "sync_all",
]

log = logging.getLogger("pleed.calendar")

REFRESH_INTERVAL_S = 600.0
NEXT_EVENTS = 3
_EMAIL = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


class CalendarError(ValueError):
    """A request about calendars that cannot be done (unknown id, bad label). Safe to show."""


def secret_name(calendar_id: str) -> str:
    return f"calendar:{calendar_id}"


# One lock per calendar id: a sync, an add (re-copied link) and a remove of the same calendar never
# interleave in this process, so a sync in flight cannot overwrite a fresh cache or re-create a removed
# one. (The CLI is another process; its writes are atomic, and the daemon's next sync corrects them.)
_locks: dict[str, threading.Lock] = {}
_locks_guard = threading.Lock()


def _lock(calendar_id: str) -> threading.Lock:
    with _locks_guard:
        return _locks.setdefault(calendar_id, threading.Lock())


NO_SECRET_ERROR = "no secret link is stored in the system keychain for this calendar"
KEYCHAIN_ERROR = "the system keychain cannot be read (locked, or no keyring backend)"
# Error codes that mean the link itself is wrong, reset or unreadable: the fix is a fresh link.
LINK_ERROR_CODES = {
    "bad_address",
    "link_rejected",
    "web_page",
    "not_ical",
    "unreadable",
    "redirects",
    "no_secret",
}


def fix_for(cal: CalendarSettings, error_code: str | None) -> str | None:
    """How to fix a calendar whose last sync failed with ``error_code`` (None when nothing to fix). The
    same text in doctor, the CLI and the API; the settings page translates by ``error_code``."""
    if error_code is None:
        return None
    test = f"`pleed calendar test {cal.id}`"
    relink = (
        f"copy the secret iCal address of {cal.label or cal.id!r} again from the calendar's settings, "
        f"store it with `pleed calendar add --id {cal.id}`"
    )
    if error_code in LINK_ERROR_CODES:
        return f"{relink}, then check {test}"
    return f"check the network connection, then {test}; if it keeps failing, {relink}"


def fix_kind(error_code: str | None) -> str | None:
    """``relink`` (copy the secret link again) or ``network`` (check the connection, then relink): which
    of the two ``fix_for`` texts applies, for the settings page to word it in its own language."""
    if error_code is None:
        return None
    return "relink" if error_code in LINK_ERROR_CODES else "network"


def _now_ms(now: datetime | None) -> int:
    return int((now or datetime.now(UTC)).timestamp() * 1000)


def find(settings: Settings, calendar_id: str) -> CalendarSettings:
    for cal in settings.calendars:
        if cal.id == calendar_id:
            return cal
    raise CalendarError(f"no calendar {calendar_id!r} (see `pleed calendar list`)")


# ---- sync ------------------------------------------------------------------------------


def _label(cal: CalendarSettings) -> str:
    return cal.label or cal.id


def sync(
    cal: CalendarSettings,
    *,
    now: datetime | None = None,
    transport: httpx.BaseTransport | None = None,
) -> CalendarCache:
    """Fetch, expand and cache one calendar. Never raises for a feed problem: a failure is recorded in
    the cache (``ok: false``, ``error``, ``error_code``) and the events of the last good sync are kept.
    A calendar that was synced before and lost its keychain entry is recorded the same way
    (``no_secret``), so the API and ``doctor`` agree. Without an earlier cache nothing is written: the
    calendar was removed meanwhile (``remove`` deletes the cache) or never synced (``describe`` reports
    the missing link either way)."""
    with _lock(cal.id):
        return _sync_locked(cal, now or datetime.now(UTC), transport)


def _sync_locked(
    cal: CalendarSettings, now: datetime, transport: httpx.BaseTransport | None
) -> CalendarCache:
    previous = cache.load(cal.id) or CalendarCache(calendar_id=cal.id)
    attempt = previous.model_copy(update={"fetched_at": _now_ms(now)})
    url = secrets.get(secret_name(cal.id))
    if not url:
        missing = attempt.model_copy(
            update={
                "ok": False,
                "error": NO_SECRET_ERROR,
                "error_code": "no_secret",
            }
        )
        log.warning("calendar %s (%s): no secret link in the keychain, not synced", _label(cal), cal.id)
        if previous.fetched_at is not None:
            cache.save(missing)
        return missing
    try:
        raw = cache.load_raw(cal.id)
        fetched = feeds.fetch(
            url,
            etag=previous.etag if raw is not None else None,
            last_modified=previous.last_modified if raw is not None else None,
            transport=transport,
        )
        body = fetched.body if fetched.body is not None else raw
        if body is None:
            raise FeedError("the server answered 304 Not Modified to a plain request", "not_modified")
        parsed = feeds.parse(body)
        events, start, end = feeds.expand(parsed, cal.id, now, cal.self_emails)
    except FeedError as exc:
        log.warning("calendar %s (%s): sync failed, keeping the last good copy: %s", _label(cal), cal.id, exc)
        result = attempt.model_copy(update={"ok": False, "error": str(exc), "error_code": exc.code})
    except Exception as exc:  # a bug must not stop the other calendars; its message may hold anything
        log.warning("calendar %s (%s): sync failed: %s", _label(cal), cal.id, type(exc).__name__)
        result = attempt.model_copy(
            update={
                "ok": False,
                "error": f"unexpected error: {type(exc).__name__}",
                "error_code": "unexpected",
            }
        )
    else:
        if fetched.body is not None:
            cache.save_raw(cal.id, fetched.body)
        result = attempt.model_copy(
            update={
                "ok": True,
                "error": None,
                "error_code": None,
                "synced_at": _now_ms(now),
                "window_start": _now_ms(start),
                "window_end": _now_ms(end),
                "etag": fetched.etag,
                "last_modified": fetched.last_modified,
                "events": events,
            }
        )
        log.info("calendar %s (%s): %d event(s)", _label(cal), cal.id, len(events))
    cache.save(result)
    return result


def sync_all(
    settings: Settings,
    *,
    now: datetime | None = None,
    transport: httpx.BaseTransport | None = None,
) -> list[CalendarCache]:
    return [sync(cal, now=now, transport=transport) for cal in settings.calendars if cal.enabled]


class _Refresher:
    def __init__(self, thread: threading.Thread, stop: threading.Event) -> None:
        self._thread, self._stop = thread, stop

    def stop(self) -> None:
        self._stop.set()
        self._thread.join(timeout=2)  # a daemon thread: a fetch in flight must not hold up shutdown


def start_refresher(
    load_settings: Callable[[], Settings],
    interval_s: float = REFRESH_INTERVAL_S,
    *,
    transport: httpx.BaseTransport | None = None,
) -> _Refresher:
    """Sync every enabled calendar now and then every ``interval_s`` on a background thread (requests
    and processing never wait for it). The settings are read again each time."""
    stop = threading.Event()

    def loop() -> None:
        while True:
            try:
                settings = load_settings()
                if settings.calendars:
                    sync_all(settings, transport=transport)
            except Exception:
                log.exception("calendar refresh failed")
            if stop.wait(interval_s):
                return

    thread = threading.Thread(target=loop, name="pleed-calendars", daemon=True)
    thread.start()
    return _Refresher(thread, stop)


# ---- add and remove --------------------------------------------------------------------


def _slug(text: str) -> str:
    if _EMAIL.match(text):
        text = text.split("@", 1)[0]
    slug = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")[:24].strip("-")
    return slug or "calendar"


def _new_id(settings: Settings, label: str) -> str:
    taken = {c.id for c in settings.calendars}
    base, n = _slug(label), 1
    candidate = base
    while candidate in taken:
        n += 1
        candidate = f"{base}-{n}"
    return candidate


def add(
    load: Callable[[], Settings],
    save: Callable[[Settings], None],
    url: str,
    *,
    label: str | None = None,
    self_emails: Iterable[str] | None = None,
    calendar_id: str | None = None,
    transport: httpx.BaseTransport | None = None,
    now: datetime | None = None,
) -> CalendarSettings:
    """Check the address with one fetch (it must parse as iCalendar), then store it in the keychain,
    add the calendar to the settings (``load``-ed again after the fetch, so a change saved meanwhile is
    kept) and ``save`` them, and cache its events. Nothing changes when the check fails (``FeedError``)
    or the save fails (the keychain entry is put back as it was).

    ``calendar_id`` naming an existing calendar replaces its address (a re-copied secret link) and,
    when given, its label and addresses. ``self_emails`` defaults to the feed's ``X-WR-CALNAME`` when
    that is an email address (Google's primary calendars)."""
    url = feeds.normalize_url(url)
    fetched = feeds.fetch(url, transport=transport)
    if fetched.body is None:
        raise FeedError("the server answered 304 Not Modified to a plain request", "not_modified")
    parsed = feeds.parse(fetched.body)
    name = feeds.calendar_name(parsed)
    emails = list(self_emails or [])
    if not emails and _EMAIL.match(name):
        emails = [name]
    now = now or datetime.now(UTC)

    def merged(settings: Settings) -> tuple[CalendarSettings, bool]:
        """The calendar to store, built from ``settings`` (an existing one keeps its fields unless this
        call names new ones), and whether it replaces one of that id."""
        existing = next((c for c in settings.calendars if c.id == calendar_id), None) if calendar_id else None
        if existing is not None:
            return (
                CalendarSettings(
                    id=existing.id,
                    label=label.strip() if label and label.strip() else existing.label,
                    self_emails=emails if self_emails else existing.self_emails or emails,
                    enabled=existing.enabled,
                ),
                True,
            )
        shown = (label or "").strip() or name or "Calendar"
        new_id = calendar_id or _new_id(settings, shown)
        return CalendarSettings(id=new_id, label=shown, self_emails=emails), False

    cal, replaced = merged(load())
    events, start, end = feeds.expand(parsed, cal.id, now, cal.self_emails)  # FeedError: nothing stored

    with config.WRITE_LOCK, _lock(cal.id):
        # Built again from the newest settings, right before saving: an edit of this calendar saved
        # meanwhile (the settings page, another process) is kept, not reverted to what was read above.
        settings = load()
        fresh, replaces = merged(settings)
        if fresh.id != cal.id or replaces != replaced:
            raise CalendarError(f"a calendar with the id {cal.id!r} was added meanwhile; try again")
        if fresh.self_emails != cal.self_emails:  # the declined-by-me filter changed meanwhile
            events, start, end = feeds.expand(parsed, fresh.id, now, fresh.self_emails)
        cal = fresh
        calendars = (
            [cal if c.id == cal.id else c for c in settings.calendars]
            if replaces
            else [*settings.calendars, cal]
        )
        previous_url = secrets.get(secret_name(cal.id))
        secrets.set(secret_name(cal.id), url)
        try:
            save(
                Settings.model_validate(
                    {**settings.model_dump(), "calendars": [c.model_dump() for c in calendars]}
                )
            )
        except BaseException:
            if previous_url is None:
                secrets.delete(secret_name(cal.id))
            else:
                secrets.set(secret_name(cal.id), previous_url)
            raise
        cache.remove(cal.id)  # the cache of an old address must not answer for the new one
        cache.save_raw(cal.id, fetched.body)
        cache.save(
            CalendarCache(
                calendar_id=cal.id,
                fetched_at=_now_ms(now),
                ok=True,
                synced_at=_now_ms(now),
                window_start=_now_ms(start),
                window_end=_now_ms(end),
                etag=fetched.etag,
                last_modified=fetched.last_modified,
                events=events,
            )
        )
    return cal


def remove(
    load: Callable[[], Settings], save: Callable[[Settings], None], calendar_id: str
) -> CalendarSettings:
    """Drop the calendar from the settings, its address from the keychain and its cache (after any sync
    of it still in flight has finished)."""
    with config.WRITE_LOCK, _lock(calendar_id):
        settings = load()
        cal = find(settings, calendar_id)
        settings.calendars = [c for c in settings.calendars if c.id != calendar_id]
        save(settings)
        secrets.delete(secret_name(calendar_id))
        cache.remove(calendar_id)
    return cal


# ---- descriptions for the API and the CLI ------------------------------------------------


def _last_sync(cal: CalendarSettings, cached: CalendarCache | None, has_link: bool) -> dict[str, Any] | None:
    if not has_link:  # whatever the cache says: without its link the calendar cannot sync (as doctor says)
        return {
            "at": cached.fetched_at if cached else None,
            "ok": False,
            "error": NO_SECRET_ERROR,
            "error_code": "no_secret",
            "fix": fix_for(cal, "no_secret"),
            "fix_kind": fix_kind("no_secret"),
            "event_count": len(cached.events) if cached else 0,
        }
    if cached is None or cached.fetched_at is None:
        return None
    return {
        "at": cached.fetched_at,
        "ok": cached.ok,
        "error": cached.error,
        "error_code": cached.error_code,
        "fix": fix_for(cal, cached.error_code),
        "fix_kind": fix_kind(cached.error_code),
        "event_count": len(cached.events),
    }


def describe(cal: CalendarSettings) -> dict[str, Any]:
    """``{id, label, self_emails, enabled, url_hint, last_sync: {at, ok, error, error_code, fix,
    event_count} | null}``; ``at`` is epoch ms; ``url_hint`` shows only the scheme and host; ``fix`` says
    how to repair a failed sync (null when it worked). A keychain that cannot be read at all is
    reported as ``keychain_unavailable`` instead of failing the whole list."""
    cached = cache.load(cal.id)
    try:
        link = secrets.get(secret_name(cal.id))
    except KeyringError:
        last_sync: dict[str, Any] | None = {
            "at": cached.fetched_at if cached else None,
            "ok": False,
            "error": KEYCHAIN_ERROR,
            "error_code": "keychain_unavailable",
            "fix": "unlock the system keychain (or install a keyring backend), then "
            f"`pleed calendar test {cal.id}`",
            "fix_kind": "keychain",
            "event_count": len(cached.events) if cached else 0,
        }
        link = None
    else:
        last_sync = _last_sync(cal, cached, bool(link))
    return {
        "id": cal.id,
        "label": cal.label,
        "self_emails": list(cal.self_emails),
        "enabled": cal.enabled,
        "url_hint": feeds.url_hint(link),
        "last_sync": last_sync,
    }


def _iso(epoch_ms: int, all_day: bool) -> str:
    moment = datetime.fromtimestamp(epoch_ms / 1000, UTC)
    return moment.date().isoformat() if all_day else moment.isoformat().replace("+00:00", "Z")


def upcoming(events: Iterable[CachedEvent], now_ms: int, limit: int = NEXT_EVENTS) -> list[CachedEvent]:
    """The next timed events (running or still to come), soonest first, the same instance once."""
    seen: set[tuple[str, int]] = set()
    found: list[CachedEvent] = []
    for event in sorted(events, key=lambda e: (e.start_ms, e.end_ms)):
        if event.all_day or event.end_ms <= now_ms or event.key in seen:
            continue
        seen.add(event.key)
        found.append(event)
        if len(found) == limit:
            break
    return found


def report(cal: CalendarSettings, cached: CalendarCache, now: datetime | None = None) -> dict[str, Any]:
    """``{ok, error, error_code, fix, at, event_count, next: [{title, start, end, has_call_link}]}``: the
    state of the last sync (``fix`` as in ``describe``) and the next three timed events; times are ISO
    8601 in UTC (``…Z``), ``at`` epoch ms."""
    return {
        "ok": cached.ok,
        "error": cached.error,
        "error_code": cached.error_code,
        "fix": fix_for(cal, cached.error_code),
        "fix_kind": fix_kind(cached.error_code),
        "at": cached.fetched_at,
        "event_count": len(cached.events),
        "next": [
            {
                "title": e.title,
                "start": _iso(e.start_ms, e.all_day),
                "end": _iso(e.end_ms, e.all_day),
                "has_call_link": has_call_link(e),
            }
            for e in upcoming(cached.events, _now_ms(now))
        ],
    }
