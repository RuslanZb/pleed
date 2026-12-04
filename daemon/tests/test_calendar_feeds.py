"""Calendar feeds: parsing, expansion (recurrences, time zones, DST), filtering, sync and its cache."""

from __future__ import annotations

import threading
import time
from datetime import UTC, datetime, timedelta

import httpx
import pytest
from calfeeds import FEED_URL, NOW, SECRET_TOKEN, FeedServer, feed, ms

from pleed import calendar, secrets
from pleed.calendar import cache, feeds, match
from pleed.config import CalendarSettings, Settings

OWNER = ["owner@example.com"]


def expand(name: str, now: datetime, emails=OWNER):
    events, _, _ = feeds.expand(feeds.parse(feed(name)), "work", now, emails)
    return events


def titles(events):
    return [e.title for e in events]


def test_parse_google_style_feed():
    parsed = feeds.parse(feed("google_style.ics"))
    assert feeds.calendar_name(parsed) == "owner@example.com"
    events = {e.title: e for e in expand("google_style.ics", NOW)}

    review = events["Design review"]
    assert (review.start_ms, review.end_ms) == (ms(2026, 12, 3, 10), ms(2026, 12, 3, 11))
    assert review.conference == "https://meet.google.com/abc-defg-hij"
    assert review.uid == "design-review@google.com"
    # Names when the feed has them; the meeting room (a resource) is not an invitee.
    assert review.invitees == ["Anna Example", "owner@example.com", "boris@example.com"]
    # Google's join instructions are not part of the agenda.
    assert feeds.agenda_of(review.description) == "Agenda:\n1. New onboarding flow\n2. Pricing page"
    assert match.has_call_link(review)

    # A local time with a TZID (Berlin, UTC+1 in December) is placed in UTC.
    lunch = events["Lunch with the team"]
    assert (lunch.start_ms, lunch.end_ms) == (ms(2026, 12, 3, 10, 30), ms(2026, 12, 3, 11, 30))
    assert not match.has_call_link(lunch)
    assert match.has_call_link(events["1:1 Anna"])  # a Zoom link in LOCATION

    holiday = events["Office closed"]
    assert holiday.all_day and holiday.start_ms == ms(2026, 12, 3, 0)

    # A floating time (no zone, no Z) is read in the feed's X-WR-TIMEZONE (Berlin, UTC+1).
    floating = events["Floating standup"]
    assert (floating.start_ms, floating.end_ms) == (ms(2026, 12, 4, 14), ms(2026, 12, 4, 14, 15))

    assert "Cancelled demo" not in events  # STATUS:CANCELLED
    assert "Long ago" not in events  # outside -2 days … +14 days


def test_declined_events_ignored():
    shown = titles(expand("google_style.ics", NOW))
    # The owner declined (address matched case-insensitively): dropped.
    assert "Sales pitch" not in shown
    # Someone else declined, the owner accepted: kept.
    assert "Planning" in shown
    # Without the owner's address nothing can be told declined.
    assert "Sales pitch" in titles(expand("google_style.ics", NOW, emails=[]))


def test_recurring_exception_and_dst():
    # New York: weekly at 10:00 local; DST ends on 1 Nov 2026, so 10:00 is 14:00 UTC before, 15:00 after.
    events = expand("recurring_dst.ics", datetime(2026, 10, 30, tzinfo=UTC))
    timed = [(e.title, e.start_ms) for e in events if not e.all_day]
    assert timed == [
        ("Weekly planning", ms(2026, 10, 29, 14)),
        ("Weekly planning", ms(2026, 11, 5, 15)),
        ("Weekly planning (moved)", ms(2026, 11, 12, 18)),  # RECURRENCE-ID: 13:00 EST that day
    ]
    # EXDATE on 19 Nov and a cancelled instance on 26 Nov: nothing left in that window.
    later = expand("recurring_dst.ics", datetime(2026, 11, 18, tzinfo=UTC))
    assert [e for e in later if e.uid == "weekly-ny@example.com"] == []

    def matched(start, end):
        found = match.find({"meeting_code": "", "started_at": start, "ended_at": end}, events)
        return found and (found.event.title, found.event.start_ms)

    # The call at the actual post-DST instance matches it; the all-day event the same day is ignored.
    assert matched(ms(2026, 11, 5, 15, 2), ms(2026, 11, 5, 15, 48)) == (
        "Weekly planning",
        ms(2026, 11, 5, 15),
    )
    # An hour early (where a naive "same UTC time every week" would put it): no event.
    assert matched(ms(2026, 11, 5, 14), ms(2026, 11, 5, 14, 50)) is None
    # The moved instance: the call at its new time gets its title; at the old time, nothing.
    assert matched(ms(2026, 11, 12, 18), ms(2026, 11, 12, 18, 45)) == (
        "Weekly planning (moved)",
        ms(2026, 11, 12, 18),
    )
    assert matched(ms(2026, 11, 12, 15), ms(2026, 11, 12, 15, 45)) is None

    # Moscow left summer time for good on 26 Oct 2014 (UTC+4 -> UTC+3): 10:00 local moves in UTC.
    moscow = expand("recurring_dst.ics", datetime(2014, 10, 20, tzinfo=UTC))
    assert [(e.title, e.start_ms) for e in moscow] == [
        ("Standup Moscow", ms(2014, 10, 20, 6)),
        ("Standup Moscow", ms(2014, 10, 27, 7)),
    ]


# ---- sync and the cache ------------------------------------------------------------------

WORK = CalendarSettings(id="work", label="Work", self_emails=OWNER)


@pytest.fixture
def server() -> FeedServer:
    secrets.set(calendar.secret_name("work"), FEED_URL)
    s = FeedServer()
    s.serve(feed("google_style.ics"), headers={"ETag": '"v1"'})
    return s


def test_bad_feed_keeps_last_good_cache(server):
    good = calendar.sync(WORK, now=NOW, transport=server.transport)
    assert good.ok and good.error is None and len(good.events) == 9
    later = NOW + timedelta(minutes=10)

    failures = {
        "html page": lambda: server.serve(
            b"<!DOCTYPE html><html><body>Sign in</body></html>", headers={"Content-Type": "text/html"}
        ),
        "garbage": lambda: server.serve(b"this is not a calendar", headers={"Content-Type": "text/plain"}),
        "expired link": lambda: server.serve(b"Not Found", status=404),
        "server error": lambda: server.serve(b"oops", status=503),
        "slow": lambda: server.fail(httpx.ReadTimeout("timed out")),
        "unreachable": lambda: server.fail(httpx.ConnectError("connection refused")),
        "huge": lambda: server.serve(b"BEGIN:VCALENDAR\r\n" + b"X" * (feeds.MAX_FEED_BYTES + 1)),
    }
    messages = {}
    for name, make_it_fail in failures.items():
        make_it_fail()
        bad = calendar.sync(WORK, now=later, transport=server.transport)
        assert not bad.ok, name
        assert bad.fetched_at == int(later.timestamp() * 1000)
        # The last good events and their time stay.
        assert bad.events == good.events, name
        assert bad.synced_at == good.synced_at, name
        assert cache.load("work") == bad
        messages[name] = bad.error

    assert "web page" in messages["html page"] and "expired" in messages["html page"]
    assert "not return an iCalendar feed" in messages["garbage"]
    assert "HTTP 404" in messages["expired link"] and "secret link" in messages["expired link"]
    assert "HTTP 503" in messages["server error"]
    assert "did not answer within 20 s" in messages["slow"]
    assert "connection refused" in messages["unreachable"]
    assert "larger than 10 MB" in messages["huge"]

    # The pipeline still finds the call in the last good copy (cache only).
    events = cache.load("work").events
    found = match.find(
        {
            "meeting_code": "abc-defg-hij",
            "started_at": ms(2026, 12, 3, 10, 5),
            "ended_at": ms(2026, 12, 3, 10, 50),
        },
        events,
    )
    assert found is not None and found.event.title == "Design review"

    # And the next good sync clears the error.
    server.serve(feed("google_style.ics"))
    assert calendar.sync(WORK, now=later, transport=server.transport).ok


def test_not_modified_reuses_the_cached_feed_with_a_moved_window(server):
    calendar.sync(WORK, now=NOW, transport=server.transport)
    server.serve(b"", status=304)
    two_days_later = NOW + timedelta(days=2)
    again = calendar.sync(WORK, now=two_days_later, transport=server.transport)
    assert server.requests[-1].headers["If-None-Match"] == '"v1"'
    assert again.ok and again.synced_at == int(two_days_later.timestamp() * 1000)
    # Re-expanded over the new window from the stored feed: Dec 3 is still inside (-2 days).
    assert "Design review" in titles(again.events)
    assert again.window_start == int((two_days_later - feeds.WINDOW_BEFORE).timestamp() * 1000)


def test_a_feed_too_big_by_its_declared_length_is_refused_before_reading(server):
    server.serve(b"BEGIN:VCALENDAR", headers={"Content-Length": str(feeds.MAX_FEED_BYTES + 1)})
    with pytest.raises(feeds.FeedError, match="larger than 10 MB"):
        feeds.fetch(FEED_URL, transport=server.transport)


def test_a_missing_keychain_entry_is_a_sync_error():
    result = calendar.sync(CalendarSettings(id="gone", label="Gone"), now=NOW)
    assert not result.ok and "keychain" in result.error


def test_url_hint_and_webcal():
    assert feeds.url_hint(FEED_URL) == "https://calendar.google.com/…"
    assert (
        feeds.url_hint("webcal://p01-caldav.icloud.com/published/2/secret")
        == "https://p01-caldav.icloud.com/…"
    )
    assert feeds.normalize_url("webcal://example.com/x.ics") == "https://example.com/x.ics"
    for bad in ("file:///etc/passwd", "ftp://example.com/x", "not a url", ""):
        with pytest.raises(feeds.FeedError):
            feeds.normalize_url(bad)


def test_the_refresher_syncs_enabled_calendars_in_the_background(server):
    settings = Settings(calendars=[WORK, CalendarSettings(id="off", label="Off", enabled=False)])
    refresher = calendar.start_refresher(lambda: settings, interval_s=60, transport=server.transport)
    try:
        for _ in range(200):
            if cache.load("work") is not None:
                break
            time.sleep(0.01)
    finally:
        refresher.stop()
    assert cache.load("work") is not None and cache.load("work").ok
    assert cache.load("off") is None


class FakeClock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


def test_a_slow_dripping_feed_hits_the_total_deadline(monkeypatch):
    clock = FakeClock()
    monkeypatch.setattr(feeds, "_clock", clock)
    sent = []

    def drip():
        yield b"BEGIN:VCALENDAR\r\n"
        while True:  # a byte every 5 s: no single read ever times out
            clock.now += 5
            sent.append(1)
            yield b"X"

    server = FeedServer()
    server.respond = lambda request: httpx.Response(
        200, content=drip(), headers={"Content-Type": "text/calendar"}
    )
    with pytest.raises(feeds.FeedError, match="within 20 s"):
        feeds.fetch(FEED_URL, transport=server.transport)
    assert len(sent) <= 5  # stopped at the deadline, not after the whole (endless) body


def test_the_streamed_cap_stops_a_body_without_content_length():
    chunk = b"X" * (1024 * 1024)
    sent = []

    def endless():
        yield b"BEGIN:VCALENDAR\r\n"
        while True:
            sent.append(1)
            yield chunk

    server = FeedServer()
    server.respond = lambda request: httpx.Response(
        200, content=endless(), headers={"Content-Type": "text/calendar"}
    )
    with pytest.raises(feeds.FeedError, match="larger than 10 MB"):
        feeds.fetch(FEED_URL, transport=server.transport)
    assert "content-length" not in {k.lower() for k in server.requests[0].headers} and len(sent) <= 11


def test_only_https_and_redirects_only_to_https():
    with pytest.raises(feeds.FeedError, match="https"):
        feeds.normalize_url("http://calendar.example.com/basic.ics")
    assert feeds.normalize_url("webcal://calendar.example.com/x.ics") == "https://calendar.example.com/x.ics"

    server = FeedServer()

    def redirect_to(target):
        def respond(request):
            if request.url.host == "calendar.google.com":
                return httpx.Response(302, headers={"Location": target})
            return httpx.Response(
                200, content=feed("google_style.ics"), headers={"Content-Type": "text/calendar"}
            )

        return respond

    server.respond = redirect_to("http://evil.example.net/cal/secret-token-2")
    with pytest.raises(feeds.FeedError, match="https") as caught:
        feeds.fetch(FEED_URL, transport=server.transport)
    assert "secret-token-2" not in str(caught.value)
    assert [r.url.host for r in server.requests] == ["calendar.google.com"]  # never followed

    server.respond = redirect_to("https://p01.example.net/cal/secret-token-3")
    assert feeds.fetch(FEED_URL, transport=server.transport).body == feed("google_style.ics")


def test_error_messages_never_show_any_address():
    server = FeedServer()
    other = "https://other.example.net/cal/secret-token-2"

    def respond(request):
        if request.url.host == "calendar.google.com":
            return httpx.Response(302, headers={"Location": other})
        raise httpx.ConnectError(f"cannot connect to {request.url} or {other}?x=1", request=request)

    server.respond = respond
    with pytest.raises(feeds.FeedError) as caught:
        feeds.fetch(FEED_URL, transport=server.transport)
    message = str(caught.value)
    assert "secret-token-2" not in message and SECRET_TOKEN not in message
    assert "https://other.example.net/…" in message


def test_remove_waits_for_a_sync_in_flight_and_leaves_no_cache(server):
    settings = Settings(calendars=[WORK])
    started, release = threading.Event(), threading.Event()

    def slow(request):
        started.set()
        release.wait(5)
        return httpx.Response(
            200, content=feed("google_style.ics"), headers={"Content-Type": "text/calendar"}
        )

    server.respond = slow
    syncing = threading.Thread(
        target=calendar.sync, args=(WORK,), kwargs={"now": NOW, "transport": server.transport}
    )
    syncing.start()
    assert started.wait(5)
    removing = threading.Thread(target=calendar.remove, args=(lambda: settings, lambda s: None, "work"))
    removing.start()
    removing.join(0.2)
    assert removing.is_alive()  # waits for the sync
    release.set()
    syncing.join(5)
    removing.join(5)
    assert cache.load("work") is None and cache.load_raw("work") is None
    assert secrets.get(calendar.secret_name("work")) is None

    # A refresher still holding the old settings syncs it afterwards: nothing is written back.
    calendar.sync(WORK, now=NOW, transport=server.transport)
    assert not (cache.cache_dir() / "work.json").exists()


# ---- parked Task 4 findings (fixed in Task 7) -----------------------------------------------


def test_a_stalled_read_cannot_outlast_the_total_deadline(monkeypatch):
    """One read that never returns (no chunk, so no check between chunks) still ends at the deadline."""
    monkeypatch.setattr(feeds, "FETCH_TIMEOUT_S", 0.3)
    release = threading.Event()

    def stalled():
        yield b"BEGIN:VCALENDAR\r\n"
        release.wait(10)  # the server sends nothing more
        yield b"END:VCALENDAR\r\n"

    server = FeedServer()
    server.respond = lambda request: httpx.Response(
        200, content=stalled(), headers={"Content-Type": "text/calendar"}
    )
    started = time.monotonic()
    try:
        with pytest.raises(feeds.FeedError) as caught:
            feeds.fetch(FEED_URL, transport=server.transport)
    finally:
        release.set()
    assert caught.value.code == "timeout"
    assert time.monotonic() - started < 2
    assert SECRET_TOKEN not in str(caught.value)


def test_a_lost_keychain_entry_is_recorded_so_the_api_and_doctor_agree(server):
    cal = CalendarSettings(id="work", label="Work")
    secrets.set("calendar:work", FEED_URL)
    assert calendar.sync(cal, now=NOW, transport=server.transport).ok
    secrets.delete("calendar:work")

    result = calendar.sync(cal, now=NOW, transport=server.transport)
    assert result.ok is False and result.error_code == "no_secret"
    stored = cache.load("work")
    assert stored.ok is False and stored.error_code == "no_secret"
    assert stored.events, "the last good events are kept"
    described = calendar.describe(cal)["last_sync"]
    assert described["ok"] is False and described["error_code"] == "no_secret"
    assert "pleed calendar add --id work" in described["fix"]

    # A hand-written entry that never had a link: reported the same way, without a cache file.
    never = CalendarSettings(id="never", label="Never")
    calendar.sync(never, now=NOW, transport=server.transport)
    assert cache.load("never") is None
    assert calendar.describe(never)["last_sync"]["error_code"] == "no_secret"


def test_a_sync_after_remove_leaves_no_cache_behind(server):
    settings = Settings()
    holder = {"settings": settings}

    def load():
        return holder["settings"].model_copy(deep=True)

    def save(s):
        holder["settings"] = s

    cal = calendar.add(load, save, FEED_URL, label="Work", transport=server.transport, now=NOW)
    calendar.remove(load, save, cal.id)
    calendar.sync(cal, now=NOW, transport=server.transport)  # a refresh that read the settings before
    assert cache.load(cal.id) is None


def test_add_with_an_existing_id_keeps_a_settings_edit_made_meanwhile(server, monkeypatch):
    holder = {"settings": Settings()}

    def load():
        return holder["settings"].model_copy(deep=True)

    def save(s):
        holder["settings"] = s

    calendar.add(load, save, FEED_URL, label="Work", transport=server.transport, now=NOW)
    real_expand = feeds.expand

    def expand_while_edited(*args, **kwargs):
        # The settings page saves an edit of the same calendar while the new link is being checked.
        edited = load()
        edited.calendars[0].enabled = False
        edited.calendars[0].self_emails = ["me@example.com"]
        save(edited)
        return real_expand(*args, **kwargs)

    monkeypatch.setattr(feeds, "expand", expand_while_edited)
    calendar.add(load, save, FEED_URL + "?v=2", calendar_id="work", transport=server.transport, now=NOW)
    (after,) = holder["settings"].calendars
    assert after.enabled is False
    assert after.self_emails == ["me@example.com"]
    assert after.label == "Work"
    assert secrets.get("calendar:work") == FEED_URL + "?v=2"
