"""Calendar feeds: download a secret iCal address, parse it, expand it into event instances.

The address grants read access to a calendar, so it is a secret: it never appears in a log line (httpx's
own request log is silenced), in an error message, or anywhere but the keychain. Errors raised here
are :class:`FeedError` with a message written for the user that never contains the address.

HTTP: 20 s in total (see ``fetch``), at most 10 MB, redirects followed (at most 5), ``ETag`` /
``Last-Modified`` sent back as ``If-None-Match`` / ``If-Modified-Since``. The body must parse as
iCalendar whatever its content type; an HTML page (expired link, captive portal, sign-in page) is
reported as such.
"""

from __future__ import annotations

import logging
import re
import threading
import time
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from typing import TYPE_CHECKING, Any
from urllib.parse import quote, unquote, urlsplit

import httpx

from pleed.calendar.cache import CachedEvent

if TYPE_CHECKING:  # imported where a feed is read: a missing one must not break every command
    import icalendar

__all__ = [
    "FETCH_TIMEOUT_S",
    "MAX_FEED_BYTES",
    "WINDOW_AFTER",
    "WINDOW_BEFORE",
    "FeedError",
    "Fetched",
    "agenda_of",
    "calendar_name",
    "expand",
    "fetch",
    "normalize_url",
    "parse",
    "url_hint",
]

log = logging.getLogger("pleed.calendar")

FETCH_TIMEOUT_S = 20.0
MAX_FEED_BYTES = 10 * 1024 * 1024
MAX_REDIRECTS = 5
WINDOW_BEFORE = timedelta(days=2)
WINDOW_AFTER = timedelta(days=14)
TEXT_CHARS = 4000  # per text field of an event kept in the cache
USER_AGENT = "pleed"
# Google appends its join instructions to the description between lines of this marker.
_INVITE_MARKER = r"-::~[:~]*::-"
_GOOGLE_INVITE_BLOCK = re.compile(rf"{_INVITE_MARKER}.*?(?:{_INVITE_MARKER}|\Z)", re.DOTALL)
_HTML_TAG = re.compile(r"<[^>]{1,200}>")
_ANY_URL = re.compile(r"\b[a-zA-Z][a-zA-Z0-9+.-]{1,15}://[^\s'\"<>]+")
_clock = time.monotonic  # the fetch deadline's clock (tests replace it)


class FeedError(Exception):
    """A feed could not be fetched or parsed. The message is for the user and never holds the address;
    ``code`` is stable (the settings page translates by it, ``calendar.fix_for`` picks the fix by it):
    ``bad_address``, ``link_rejected``, ``web_page``, ``not_ical``, ``unreadable``, ``redirects``,
    ``http_error``, ``timeout``, ``too_large``, ``network``, ``not_modified`` (and, from ``calendar``:
    ``no_secret``, ``unexpected``)."""

    def __init__(self, message: str, code: str = "unexpected") -> None:
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class Fetched:
    """``body`` is None when the server answered 304 (the cached copy is still current)."""

    body: bytes | None
    etag: str | None = None
    last_modified: str | None = None


def normalize_url(url: str) -> str:
    """``webcal://`` (what Apple and Outlook hand out) is HTTPS. Raises ``FeedError`` for anything that
    is not an https address after that: a secret link must not travel in clear text."""
    url = url.strip()
    if url.lower().startswith("webcal://"):
        url = "https://" + url[len("webcal://") :]
    parts = urlsplit(url)
    if parts.scheme.lower() != "https" or not parts.hostname:
        raise FeedError("not a calendar address: expected https://… (the secret iCal link)", "bad_address")
    return url


def url_hint(url: str | None) -> str:
    """What may be shown of an address: scheme and host, the rest hidden (``https://host/…``)."""
    if not url:
        return ""
    try:
        parts = urlsplit(normalize_url(url))
    except (FeedError, ValueError):
        return "…"
    return f"{parts.scheme.lower()}://{parts.hostname}/…"


def _hidden_forms(url: str) -> list[str]:
    """Every way the secret parts of ``url`` could appear in a library's message."""
    parts = urlsplit(url)
    secret = [url, parts.path, parts.query, parts.netloc, f"{parts.path}?{parts.query}"]
    forms: set[str] = set()
    for text in secret:
        if len(text) > 1:
            forms |= {text, unquote(text), quote(unquote(text), safe="/:@?=&")}
    host = parts.hostname or ""
    return sorted((f for f in forms if f and f not in (host, "/")), key=len, reverse=True)


def _host_only(match: re.Match[str]) -> str:
    try:
        parts = urlsplit(match.group(0))
        return f"{parts.scheme.lower()}://{parts.hostname or '…'}/…"
    except ValueError:
        return "…"


def _scrub(text: str, *urls: str) -> str:
    """``text`` with every address cut to its scheme and host, then any leftover part of ``urls`` (a
    bare path or query, a %-decoded form) hidden too."""
    text = _ANY_URL.sub(_host_only, text)
    for url in urls:
        for form in _hidden_forms(url):
            text = text.replace(form, "…")
    return text[:300]


def _request_url(exc: Exception) -> str | None:
    """The address of the request an httpx error is about (a redirect target, say), if it has one."""
    try:
        request = exc.request  # type: ignore[attr-defined]
    except (AttributeError, RuntimeError):  # httpx raises RuntimeError when no request is attached
        return None
    return str(request.url) if request is not None else None


def _silence_httpx() -> None:
    # httpx logs every request line, address included, at INFO; the address is a secret.
    for noisy in ("httpx", "httpcore"):
        logging.getLogger(noisy).setLevel(logging.WARNING)


def _https_redirects_only(response: httpx.Response) -> None:
    if response.has_redirect_location:
        target = response.url.join(response.headers["location"])
        if target.scheme != "https":
            raise FeedError(
                f"{response.url.host} redirected the feed to a non-https address; refused", "redirects"
            )


def fetch(
    url: str,
    *,
    etag: str | None = None,
    last_modified: str | None = None,
    transport: httpx.BaseTransport | None = None,
) -> Fetched:
    """Download the feed within ``FETCH_TIMEOUT_S`` in total (connect, redirects and the whole body).
    Raises :class:`FeedError` (timeout, refused, HTTP error, too big, a redirect to plain http).

    httpx limits each connect and each read, never the whole, and a deadline checked between body
    chunks cannot end a read that never returns. So the download runs on a worker thread and the caller
    waits for it at most until the deadline: past it the caller gets the timeout error at once, and the
    abandoned worker stops at its next chunk or when its own read times out (``FETCH_TIMEOUT_S``)."""
    url = normalize_url(url)
    _silence_httpx()
    limit = FETCH_TIMEOUT_S
    host = urlsplit(url).hostname
    outcome: dict[str, Any] = {}
    abandoned = threading.Event()

    def work() -> None:
        try:
            outcome["fetched"] = _download(url, etag, last_modified, transport, limit, abandoned)
        except BaseException as exc:  # handed to the caller; nothing is raised on this thread
            outcome["error"] = exc

    worker = threading.Thread(target=work, name="pleed-feed", daemon=True)
    worker.start()
    worker.join(limit)
    if worker.is_alive():
        abandoned.set()
        raise FeedError(f"{host} did not send the feed within {limit:g} s", "timeout")
    if "error" in outcome:
        raise outcome["error"]
    return outcome["fetched"]


def _download(
    url: str,
    etag: str | None,
    last_modified: str | None,
    transport: httpx.BaseTransport | None,
    limit: float,
    abandoned: threading.Event,
) -> Fetched:
    headers = {"User-Agent": USER_AGENT, "Accept": "text/calendar, */*;q=0.1"}
    if etag:
        headers["If-None-Match"] = etag
    if last_modified:
        headers["If-Modified-Since"] = last_modified
    host = urlsplit(url).hostname
    too_large = FeedError(f"the feed is larger than {MAX_FEED_BYTES // (1024 * 1024)} MB", "too_large")
    slow = FeedError(f"{host} did not send the feed within {limit:g} s", "timeout")
    # A server dripping a byte at a time never trips a read timeout: the deadline is also checked
    # between the chunks, which ends this worker soon after the caller gave up on it.
    deadline = _clock() + limit
    try:
        with (
            httpx.Client(
                timeout=limit,
                transport=transport,
                follow_redirects=True,
                max_redirects=MAX_REDIRECTS,
                event_hooks={"response": [_https_redirects_only]},
            ) as http,
            http.stream("GET", url, headers=headers) as response,
        ):
            if response.status_code == 304:
                return Fetched(None, etag, last_modified)
            if response.status_code in (401, 403, 404, 410):
                raise FeedError(
                    f"{host} answered HTTP {response.status_code}: the secret link was probably reset "
                    "or the calendar is no longer shared",
                    "link_rejected",
                )
            if not response.is_success:
                raise FeedError(f"{host} answered HTTP {response.status_code}", "http_error")
            declared = response.headers.get("content-length", "")
            if declared.isdigit() and int(declared) > MAX_FEED_BYTES:
                raise too_large
            body = bytearray()
            # iter_bytes decodes each network chunk whole, so a gzip bomb can briefly hold one chunk
            # inflated (about 1000x, some tens of MB) before this check: bounded, so accepted.
            for part in response.iter_bytes():
                body += part
                if len(body) > MAX_FEED_BYTES:
                    raise too_large
                if _clock() > deadline or abandoned.is_set():
                    raise slow
            if _clock() > deadline:
                raise slow
            return Fetched(
                bytes(body),
                response.headers.get("etag"),
                response.headers.get("last-modified"),
            )
    except FeedError:
        raise
    except httpx.TimeoutException:
        raise FeedError(f"{host} did not answer within {limit:g} s", "timeout") from None
    except httpx.TooManyRedirects:
        raise FeedError(f"{host} redirected more than {MAX_REDIRECTS} times", "redirects") from None
    except Exception as exc:  # httpx.HTTPError, InvalidURL, StreamError …: their text may hold the address
        hidden = [url] + [u for u in (_request_url(exc),) if u]
        reason = _scrub(f"{type(exc).__name__}: {exc}", *hidden)
        raise FeedError(f"cannot download the feed from {host}: {reason}", "network") from None


def parse(body: bytes) -> icalendar.Calendar:
    """The feed as a calendar; :class:`FeedError` when it is not iCalendar (an HTML page, say)."""
    head = body[:512].lstrip().lower()
    if head.startswith((b"<!doctype html", b"<html", b"<?xml", b"<")):
        raise FeedError(
            "the address returned a web page, not a calendar: the secret link may have expired, or a "
            "network sign-in page is in the way",
            "web_page",
        )
    import icalendar  # here, not at the top: see the TYPE_CHECKING import

    try:
        calendar = icalendar.Calendar.from_ical(body)
    except Exception:
        raise FeedError("the address did not return an iCalendar feed", "not_ical") from None
    if getattr(calendar, "name", None) != "VCALENDAR":
        raise FeedError("the address did not return an iCalendar feed", "not_ical")
    return calendar


def calendar_name(calendar: icalendar.Calendar) -> str:
    """``X-WR-CALNAME``: Google puts the owner's address there for a primary calendar."""
    return " ".join(str(calendar.get("X-WR-CALNAME") or "").split())


def _text(component: Any, name: str) -> str:
    value = component.get(name)
    if value is None:
        return ""
    if isinstance(value, list):
        value = value[0] if value else ""
    return str(value).strip()[:TEXT_CHARS]


def _email(address: Any) -> str:
    text = str(address or "").strip()
    if text.lower().startswith("mailto:"):
        text = text[len("mailto:") :]
    return text.strip().lower()


def _attendees(component: Any) -> list[Any]:
    value = component.get("ATTENDEE")
    if value is None:
        return []
    return list(value) if isinstance(value, list) else [value]


def _declined_by_self(component: Any, self_emails: Iterable[str]) -> bool:
    """True when the owner appears among the attendees and every one of their addresses declined."""
    own = {e.lower() for e in self_emails}
    mine = [a for a in _attendees(component) if _email(a) in own]
    return bool(mine) and all(str(a.params.get("PARTSTAT", "")).upper() == "DECLINED" for a in mine)


def _invitees(component: Any) -> list[str]:
    """Who was invited, by name when the feed has it; rooms and resources left out."""
    names: list[str] = []
    for attendee in _attendees(component):
        if str(attendee.params.get("CUTYPE", "INDIVIDUAL")).upper() in ("ROOM", "RESOURCE"):
            continue
        name = " ".join(str(attendee.params.get("CN", "")).split()) or _email(attendee)
        if name and name not in names:
            names.append(name)
    return names


def agenda_of(description: str) -> str:
    """The event's description without Google's join instructions or HTML tags."""
    text = _GOOGLE_INVITE_BLOCK.sub("", description)
    text = _HTML_TAG.sub(" ", text.replace("<br>", "\n").replace("<br/>", "\n"))
    lines = [" ".join(line.split()) for line in text.splitlines()]
    return "\n".join(line for line in lines if line).strip()


def _epoch_ms(value: date | datetime) -> tuple[int, bool]:
    """Epoch ms (UTC) and whether it was a date (all-day). A floating time is read in the local zone."""
    if isinstance(value, datetime):
        return int(value.astimezone(UTC).timestamp() * 1000), False
    return int(datetime(value.year, value.month, value.day, tzinfo=UTC).timestamp() * 1000), True


def expand(
    calendar: icalendar.Calendar,
    calendar_id: str,
    now: datetime,
    self_emails: Iterable[str] = (),
) -> tuple[list[CachedEvent], datetime, datetime]:
    """The event instances that touch ``now - 2 days … now + 14 days`` (recurrences expanded, moved and
    cancelled instances applied), without cancelled ones and without those the owner declined.
    Returns them with the window."""
    import recurring_ical_events  # here, not at the top: see the TYPE_CHECKING import

    start, end = now - WINDOW_BEFORE, now + WINDOW_AFTER
    emails = list(self_emails)
    try:
        instances = recurring_ical_events.of(calendar, skip_bad_series=True).between(start, end)
    except Exception as exc:
        raise FeedError(f"the feed could not be read: {type(exc).__name__}", "unreadable") from None
    events: list[CachedEvent] = []
    for component in instances:
        if str(component.get("STATUS", "")).upper() == "CANCELLED":
            continue
        if _declined_by_self(component, emails):
            continue
        try:
            first, last = component.start, component.end
        except Exception:  # an event without a start cannot be placed
            continue
        start_ms, all_day = _epoch_ms(first)
        end_ms, _ = _epoch_ms(last)
        events.append(
            CachedEvent(
                calendar_id=calendar_id,
                uid=_text(component, "UID"),
                title=" ".join(_text(component, "SUMMARY").split()),
                start_ms=start_ms,
                end_ms=max(end_ms, start_ms),
                all_day=all_day,
                location=_text(component, "LOCATION"),
                description=_text(component, "DESCRIPTION"),
                url=_text(component, "URL"),
                conference=_text(component, "X-GOOGLE-CONFERENCE"),
                invitees=_invitees(component),
            )
        )
    events.sort(key=lambda e: (e.start_ms, e.end_ms, e.uid))
    return events, start, end
