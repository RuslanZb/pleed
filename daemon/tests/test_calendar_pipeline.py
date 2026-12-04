"""The pipeline names the call after its calendar event, from the cache only."""

from __future__ import annotations

import json
from datetime import UTC, datetime
from pathlib import Path

import httpx
import pytest
from calfeeds import FEED_URL, FeedServer, feed, ms
from synth import SID, T0, SynthStream, speech_frames, start_event, write_stream

from pleed import calendar, config
from pleed.calendar import cache
from pleed.config import Settings
from pleed.pipeline import meeting_info
from pleed.pipeline.run import process, run_session
from pleed.store import SessionStore

pytestmark = pytest.mark.usefixtures("utc_zone")
# T0 is 2026-12-03 10:15:30 UTC, inside the fixture's "Design review" (10:00-11:00, Meet abc-defg-hij).
SYNCED = datetime(2026, 12, 3, 9, tzinfo=UTC)
DURATION = 6.0


def make_session(tmp_path: Path, code: str = "abc-defg-hij") -> Path:
    store = SessionStore()
    mic = SynthStream("mic0", "mic", DURATION)
    events = [
        start_event(SID, T0, code),
        mic.added_event(),
        {"type": "directory", "t": T0, "entries": [{"participant": "me", "name": "Alex", "is_self": True}]},
        {"type": "session_end", "t": T0 + int(DURATION * 1000), "reason": "left"},
    ]
    store.append_events(SID, events, now_ms=T0)
    write_stream(store, SID, mic, tmp_path, frames=speech_frames(DURATION, [1.0]))
    return store.session_dir(SID)


@pytest.fixture
def settings(tmp_path, monkeypatch) -> Settings:
    """Settings with the "Work" calendar synced at SYNCED through a scripted server; after that, any
    HTTP client built (by a run) fails the test: processing never waits on the network."""
    out = tmp_path / "out"
    settings = Settings.model_validate(
        {
            "general": {"language": "en"},
            "transcription": {"engines": ["fake"]},
            "outputs": [
                {"type": t, "dir": str(out), "filename": "{date} {title}"}
                for t in ("markdown", "json", "txt")
            ],
        }
    )
    server = FeedServer()
    server.serve(feed("google_style.ics"))
    config.save(settings)
    calendar.add(config.load, config.save, FEED_URL, label="Work", transport=server.transport, now=SYNCED)
    settings = config.load()

    def refuse(*args, **kwargs):
        raise AssertionError("the pipeline tried to use the network")

    monkeypatch.setattr(httpx, "Client", refuse)
    return settings


def test_title_from_calendar_in_outputs(tmp_path, settings):
    session_dir = make_session(tmp_path)
    written = run_session(session_dir, settings)
    by_ext = {p.suffix: p for p in written}
    assert set(by_ext) == {".md", ".json", ".txt"}
    # The file name and every output use the event's title, not the page's ("Weekly").
    assert all(p.name.startswith("2026-12-03 Design review") for p in written)

    data = json.loads(by_ext[".json"].read_text())
    assert data["title"] == "Design review"
    assert data["calendar"] == {
        "label": "Work",
        "event_title": "Design review",
        "invitees": ["Anna Example", "owner@example.com", "boris@example.com"],
        "agenda": "Agenda:\n1. New onboarding flow\n2. Pricing page",
    }
    # Invitees are never speakers: the only speaker is the mic's owner, named by the platform.
    assert [s["name"] for s in data["speakers"]] == ["Alex"]

    md = by_ext[".md"].read_text()
    front = md.split("---")[1]
    assert "calendar:\n  label: Work\n  event_title: Design review\n" in front
    assert '  invitees: [Anna Example, "owner@example.com", "boris@example.com"]\n' in front
    assert '  agenda: "Agenda: 1. New onboarding flow 2. Pricing page"\n' in front
    assert "# Design review" in md
    assert "participants: [Alex]" in front

    txt = by_ext[".txt"].read_text().splitlines()
    assert txt[0] == "Design review"
    assert "Calendar: Work" in txt
    assert "Invitees: Anna Example, owner@example.com, boris@example.com" in txt
    assert "Agenda: Agenda: 1. New onboarding flow 2. Pricing page" in txt
    assert "Participants: Alex" in txt


def test_time_match_without_a_link_and_the_page_title_without_calendars(tmp_path, settings):
    # A call without a meeting code: the 6 s call at 10:15:30 lies inside "Design review" only.
    session_dir = make_session(tmp_path, code="")
    transcript = process(session_dir, settings)
    assert transcript.title == "Design review" and transcript.calendar is not None

    settings.calendars = []
    plain = process(session_dir, settings)
    assert plain.title == "Weekly" and plain.calendar is None  # the page title
    written = run_session(session_dir, settings)
    text = next(p for p in written if p.suffix == ".md").read_text()
    assert "calendar:" not in text and "# Weekly" in text


def test_the_match_is_kept_for_a_rerun_after_the_call_left_the_cache_window(tmp_path, settings):
    session_dir = make_session(tmp_path)
    assert process(session_dir, settings).title == "Design review"
    assert (session_dir / meeting_info.SAVED_MATCH).exists()

    # Three weeks later the cache covers only two days back: the saved match answers.
    later = cache.load("work").model_copy(
        update={"window_start": T0 + 20 * 86_400_000, "window_end": T0 + 36 * 86_400_000, "events": []}
    )
    cache.save(later)
    assert process(session_dir, settings).title == "Design review"

    # Inside the window, a fresh lookup wins (the event is gone: back to the page title).
    cache.save(later.model_copy(update={"window_start": T0 - 86_400_000}))
    assert process(session_dir, settings).title == "Weekly"


def test_a_late_meeting_code_from_the_store_is_used(tmp_path, settings):
    # The page sent no code at the start; the store got it later (session.json). 16:00-17:00 is
    # ambiguous by time ("Team sync", "Vendor call"); the late code links it to "Vendor call".
    session_dir = tmp_path / "late-code"
    session_dir.mkdir()
    (session_dir / "session.json").write_text(json.dumps({"meeting_code": "xyz-abcd-efg"}))
    call = {"meeting_code": "", "started_at": ms(2026, 12, 3, 16), "ended_at": ms(2026, 12, 3, 17)}
    info = meeting_info.lookup(session_dir, call, settings)
    assert info is not None and info.event_title == "Vendor call"
    (session_dir / "session.json").write_text("{}")
    (session_dir / meeting_info.SAVED_MATCH).unlink()
    assert meeting_info.lookup(session_dir, call, settings) is None


def test_a_broken_cache_never_fails_the_run(tmp_path, settings):
    session_dir = make_session(tmp_path)
    (cache.cache_dir() / "work.json").write_text("{not json")
    transcript = process(session_dir, settings)
    assert transcript.title == "Weekly" and transcript.calendar is None


def test_exclude_also_matches_the_calendar_event_title(tmp_path, settings):
    """The page title is generic ("Weekly"); only the calendar names the meeting "Design review"."""
    from pleed.pipeline.run import SessionExcluded

    session_dir = make_session(tmp_path)
    settings.recording.exclude = ["design review"]
    with pytest.raises(SessionExcluded):
        run_session(session_dir, settings)
    assert not (tmp_path / "out").exists() or not any((tmp_path / "out").iterdir())
