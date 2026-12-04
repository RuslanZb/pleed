"""Retention: only audio of finished sessions goes; events, session.json and failed audio stay."""

from __future__ import annotations

import os

import pytest

from pleed.config import Settings
from pleed.retention import sweep
from pleed.store import SessionStore

T0 = 1_796_292_930_000
NOW = 1_800_000_000_000
DAY_MS = 86_400_000
SID = "meet-20261203T101530-k3x7"
SID2 = "meet-20261203T102130-bbbb"


def start_event(sid, code="abc-defg-hij"):
    return {
        "type": "session_start",
        "protocol": 1,
        "session": sid,
        "platform": "meet",
        "meeting_code": code,
        "title": "Weekly",
        "url": "https://meet.example.test/x",
        "started_at": T0,
        "ext_version": "0.1.0",
        "browser": "chrome/120",
    }


@pytest.fixture
def store(tmp_path) -> SessionStore:
    return SessionStore(tmp_path / "sessions")


def make_session(store, sid, state, *, finished_ms=NOW, code="abc-defg-hij", gap=False, done_at=None):
    """A session with one audio stream (optionally with a chunk waiting behind a gap)."""
    store.append_events(sid, [start_event(sid, code)], now_ms=NOW)
    store.put_chunk(sid, "lane0", 0, T0, b"AUDIO", now_ms=NOW)
    if gap:
        store.put_chunk(sid, "lane0", 2, T0 + 4000, b"LATE", now_ms=NOW)
    store.set_state(sid, state, **({} if done_at is None else {"done_at": done_at}))
    meta = store.session_dir(sid) / "session.json"
    os.utime(meta, (finished_ms / 1000, finished_ms / 1000))  # state last changed then
    return store.session_dir(sid)


def settings(**recording) -> Settings:
    return Settings.model_validate({"recording": recording})


def test_retention_keeps_events_deletes_audio(store):
    old = make_session(store, SID, "done", finished_ms=NOW - 31 * DAY_MS)
    fresh = make_session(store, SID2, "done", finished_ms=NOW - 29 * DAY_MS, code="b")
    swept = sweep(store, settings(keep_audio=True, retention_days=30), NOW)
    assert swept == [SID]
    assert not (old / "streams").exists()
    assert (old / "events.jsonl").is_file()
    assert (old / "session.json").is_file()
    assert store.get(SID).state == "done"
    assert (fresh / "streams" / "lane0.webm").read_bytes() == b"AUDIO"


def test_keep_audio_false_deletes_after_done(store):
    done = make_session(store, SID, "done")  # finished just now
    swept = sweep(store, settings(keep_audio=False), NOW)
    assert swept == [SID]
    assert not (done / "streams").exists()
    assert (done / "events.jsonl").is_file()


def test_keep_audio_false_still_keeps_unfinished_and_failed_audio(store):
    dirs = {
        state: make_session(store, sid, state, code=state)
        for sid, state in (
            ("meet-20261203T101530-aaaa", "recording"),
            ("meet-20261203T101530-bbbb", "ended"),
            ("meet-20261203T101530-cccc", "queued"),
            ("meet-20261203T101530-dddd", "processing"),
            ("meet-20261203T101530-eeee", "failed"),
        )
    }
    assert sweep(store, settings(keep_audio=False, retention_days=0), NOW + 400 * DAY_MS) == []
    for d in dirs.values():
        assert (d / "streams" / "lane0.webm").is_file()


def test_failed_audio_survives_retention_days_too(store):
    failed = make_session(store, SID, "failed", finished_ms=NOW - 365 * DAY_MS)
    assert sweep(store, settings(keep_audio=True, retention_days=30), NOW) == []
    assert (failed / "streams" / "lane0.webm").is_file()


def test_sweep_is_idempotent(store):
    make_session(store, SID, "done", finished_ms=NOW - 40 * DAY_MS)
    cfg = settings(keep_audio=True, retention_days=30)
    assert sweep(store, cfg, NOW) == [SID]
    assert sweep(store, cfg, NOW) == []
    assert store.get(SID).state == "done"


def test_sweep_removes_pending_chunks_too(store):
    done = make_session(store, SID, "done", finished_ms=NOW - 40 * DAY_MS, gap=True)
    assert (done / "streams" / ".pending").exists()
    assert sweep(store, settings(retention_days=30), NOW) == [SID]
    assert not (done / "streams").exists()
    assert not (done / ".pending").exists()


def test_done_session_without_audio_is_not_reported(store):
    done = make_session(store, SID, "done", finished_ms=NOW - 40 * DAY_MS)
    import shutil

    shutil.rmtree(done / "streams")
    assert sweep(store, settings(retention_days=30), NOW) == []


def test_default_settings_keep_audio_for_30_days(store):
    make_session(store, SID, "done", finished_ms=NOW - 20 * DAY_MS)
    make_session(store, SID2, "done", finished_ms=NOW - 31 * DAY_MS, code="b")
    assert sweep(store, Settings(), NOW) == [SID2]


def test_done_at_decides_the_age_not_the_file_mtime(store):
    # session.json was rewritten just now (a late event or meta change), done_at is old
    stale = make_session(store, SID, "done", finished_ms=NOW, done_at=NOW - 31 * DAY_MS)
    # the opposite: an old mtime (e.g. a restored backup) but finished a day ago
    recent = make_session(store, SID2, "done", finished_ms=NOW - 90 * DAY_MS, done_at=NOW - DAY_MS, code="b")
    assert sweep(store, settings(retention_days=30), NOW) == [SID]
    assert not (stale / "streams").exists()
    assert (recent / "streams").is_dir()


def test_a_later_meta_rewrite_does_not_postpone_deletion(store):
    done = make_session(store, SID, "done", finished_ms=NOW - 31 * DAY_MS, done_at=NOW - 31 * DAY_MS)
    store.set_state(SID, "done", title="Renamed")  # rewrites session.json, mtime is now fresh
    os.utime(done / "session.json", None)
    assert sweep(store, settings(retention_days=30), NOW + 1000) == [SID]


def test_a_stale_done_session_keeps_its_audio_until_it_ran_again(store):
    d = make_session(store, SID, "done")
    store.put_chunk(SID, "lane0", 1, T0 + 2000, b"LATE", now_ms=NOW)  # late data: stale
    assert sweep(store, settings(keep_audio=False), NOW) == []
    assert (d / "streams" / "lane0.webm").read_bytes() == b"AUDIOLATE"
