"""Which event a call was: link first, then a single time candidate, else nothing."""

from __future__ import annotations

from calfeeds import NOW, feed, ms

from pleed.calendar import feeds, match
from pleed.calendar.cache import CachedEvent


def events():
    found, _, _ = feeds.expand(feeds.parse(feed("google_style.ics")), "work", NOW, ["owner@example.com"])
    return found


def call(start, end, code=""):
    return {"meeting_code": code, "started_at": start, "ended_at": end}


def test_link_match_wins_over_time():
    # 10:35-11:25 overlaps "Design review" (25 min) less than "Lunch with the team" (50 min).
    meta = call(ms(2026, 12, 3, 10, 35), ms(2026, 12, 3, 11, 25), code="abc-defg-hij")
    found = match.find(meta, events())
    assert found is not None and (found.event.title, found.how) == ("Design review", "link")
    # Without the code the same call has two time candidates: no title.
    assert match.find(call(meta["started_at"], meta["ended_at"]), events()) is None


def test_link_match_takes_the_instance_at_the_call_not_another_week():
    weekly = [
        CachedEvent(
            calendar_id="work",
            uid="weekly",
            title=f"Weekly {day}",
            start_ms=ms(2026, 12, day, 10),
            end_ms=ms(2026, 12, day, 11),
            conference="https://meet.google.com/abc-defg-hij",
        )
        for day in (1, 8, 15)
    ]
    found = match.find(call(ms(2026, 12, 8, 10, 5), ms(2026, 12, 8, 10, 40), "abc-defg-hij"), weekly)
    assert found is not None and found.event.title == "Weekly 8"
    # Joined 20 minutes after it ended: still that instance (within the slack), by link.
    late = match.find(call(ms(2026, 12, 8, 11, 20), ms(2026, 12, 8, 11, 40), "abc-defg-hij"), weekly)
    assert late is not None and (late.event.title, late.how) == ("Weekly 8", "link")
    # Days away from any instance: no link match.
    assert match.find(call(ms(2026, 12, 4, 10), ms(2026, 12, 4, 11), "abc-defg-hij"), weekly) is None


def test_time_match_single_candidate():
    # 14:00-14:40: "1:1 Anna" overlaps 30 min; "Coffee" (14:35-15:00) only 5 min, under both 10 min
    # and half of the call (20 min).
    found = match.find(call(ms(2026, 12, 3, 14), ms(2026, 12, 3, 14, 40)), events())
    assert found is not None and (found.event.title, found.how) == ("1:1 Anna", "time")
    # A 6-minute call inside "Coffee": overlap 6 min < 10 min, but it is all of the call (>= 50 %).
    short = match.find(call(ms(2026, 12, 3, 14, 40), ms(2026, 12, 3, 14, 46)), events())
    assert short is not None and short.event.title == "Coffee"
    # All-day events never match: a call at 08:00 overlaps only "Office closed".
    assert match.find(call(ms(2026, 12, 3, 8), ms(2026, 12, 3, 8, 30)), events()) is None
    # No overlap at all: nothing.
    assert match.find(call(ms(2026, 12, 3, 20), ms(2026, 12, 3, 21)), events()) is None


def test_ambiguous_overlap_not_used():
    # 16:00-17:00: "Team sync" and "Vendor call" both overlap by at least 10 minutes.
    assert match.find(call(ms(2026, 12, 3, 16), ms(2026, 12, 3, 17)), events()) is None
    # A link to one of them settles it.
    linked = match.find(call(ms(2026, 12, 3, 16), ms(2026, 12, 3, 17), "xyz-abcd-efg"), events())
    assert linked is not None and linked.event.title == "Vendor call"
    # The same instance seen in two calendars (an invite in both) is one candidate, not two.
    one = next(e for e in events() if e.title == "1:1 Anna")
    twice = [one, one.model_copy(update={"calendar_id": "personal"})]
    found = match.find(call(ms(2026, 12, 3, 14), ms(2026, 12, 3, 14, 40)), twice)
    assert found is not None and found.event.title == "1:1 Anna"


def test_a_call_without_an_end_matches_the_event_running_at_its_start():
    found = match.find(call(ms(2026, 12, 3, 14, 10), None), events())
    assert found is not None and found.event.title == "1:1 Anna"
    assert match.find({"meeting_code": "", "started_at": None}, events()) is None


def test_meeting_codes_from_links():
    text = (
        "Join https://meet.google.com/ABC-defg-hij?authuser=0 or https://us02web.zoom.us/j/81234567890?pwd=x"
    )
    assert match.meeting_codes(text) == {"abcdefghij", "81234567890"}


def test_time_match_skips_event_linking_another_meeting():
    """An ad-hoc Meet during a booked slot whose event links a different Meet: not that meeting."""
    booked = CachedEvent(
        calendar_id="work",
        uid="one-on-one",
        title="1:1 with Bob",
        start_ms=ms(2026, 12, 9, 15),
        end_ms=ms(2026, 12, 9, 16),
        location="https://meet.google.com/abc-defg-hij",
    )
    adhoc = {**call(ms(2026, 12, 9, 15, 5), ms(2026, 12, 9, 15, 50), "xyz-wxyz-xyz"), "platform": "meet"}
    assert match.find(adhoc, [booked]) is None
    # An event with no call link stays eligible by time, and so does one linking another platform.
    no_link = booked.model_copy(update={"location": "Room 4"})
    found = match.find(adhoc, [no_link])
    assert found is not None and found.how == "time"
    zoom = booked.model_copy(update={"location": "https://zoom.us/j/1234567890"})
    assert match.find(adhoc, [zoom]) is not None
    # A call without a code is matched by time as before.
    assert match.find(call(adhoc["started_at"], adhoc["ended_at"]), [booked]) is not None


def test_discord_code_matches_its_channel_link():
    """The adapter's meeting code `<server>/<channel>` is found in a Discord channel link of an event."""
    link = "https://discord.com/channels/111111111111111111/222222222222222222"
    event = CachedEvent(
        calendar_id="work",
        uid="standup",
        title="Standup on Discord",
        start_ms=ms(2026, 12, 9, 10),
        end_ms=ms(2026, 12, 9, 11),
        location=link,
    )
    assert match._carries(event, "111111111111111111/222222222222222222")
    assert not match._carries(event, "111111111111111111/333333333333333333")
