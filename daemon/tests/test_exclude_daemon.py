"""The exclude list in the daemon: the shared rule, and a session on the list is dropped."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from synth import SID, T0, SynthStream, build_session, speech_frames, write_stream

from pleed import config
from pleed import store as store_module
from pleed.config import Settings
from pleed.exclude import is_excluded
from pleed.pipeline import run as run_module
from pleed.pipeline.run import SessionExcluded, run_session, run_session_with_hooks
from pleed.queue import JobQueue, NotRetryable, RunResult, subprocess_runner
from pleed.store import SessionStore

CASES = json.loads(
    (Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "exclude_cases.json").read_text("utf-8")
)
NOW = 1_000_000_000


@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
def test_exclude_rule_matches_relay_rule(case):
    # The extension's relay is tested against the same file (extension/tests/exclude.test.ts).
    assert is_excluded(case["patterns"], *case["texts"]) is case["excluded"]


def _settings(exclude, tmp_path, hook_marker: Path | None = None) -> Settings:
    data = {
        "recording": {"exclude": exclude},
        "transcription": {"engines": ["fake"]},
        "outputs": [{"type": "markdown", "dir": str(tmp_path / "out")}],
    }
    if hook_marker is not None:
        data["hooks"] = {"run_command": ["touch", str(hook_marker)]}
    return Settings.model_validate(data)


def _session(tmp_path) -> tuple[SessionStore, Path]:
    streams = [SynthStream("mic0", "mic", 6.0)]
    events = [
        streams[0].added_event(),
        {"type": "directory", "t": T0, "entries": [{"participant": "me", "name": "Alex", "is_self": True}]},
        {"type": "session_end", "t": T0 + 6000, "reason": "left"},
    ]
    store = SessionStore()
    d = build_session(store, [], events, workdir=tmp_path)
    write_stream(store, SID, streams[0], tmp_path, frames=speech_frames(6.0, [1.0]))
    return store, d


def _excluding_runner(tmp_path, during=None):
    """A runner that does what the pipeline does for a call on the list (the real code path), and
    optionally runs ``during()`` right after the decision, while the session is still ``processing``."""

    def runner(session_dir):
        with pytest.raises(SessionExcluded):
            run_session_with_hooks(session_dir, _settings(["weekly"], tmp_path))
        if during is not None:
            during()
        return RunResult(ok=True, excluded=True)

    return runner


def test_excluded_session_audio_deleted_no_outputs(tmp_path):
    store, d = _session(tmp_path)
    marker = tmp_path / "hook-ran"
    settings = _settings(["weekly"], tmp_path, marker)  # the synthetic call is titled "Weekly"
    assert any((d / "streams").glob("*.webm"))

    with pytest.raises(SessionExcluded):
        run_session_with_hooks(d, settings)

    assert not (d / "streams").exists()
    assert not (d / ".pending").exists()
    assert not (d / run_module.TRANSCRIPT_FILENAME).exists()
    assert not (d / run_module.OUTPUTS_MANIFEST).exists()
    assert not (tmp_path / "out").exists()  # no output file
    assert not marker.exists()  # no hook ran
    assert sorted(x.name for x in d.iterdir()) == ["excluded", "session.json"]  # no events, no audio


def test_run_session_raises_for_excluded_and_writes_nothing(tmp_path):
    _, d = _session(tmp_path)
    with pytest.raises(SessionExcluded):
        run_session(d, _settings(["abc-defg"], tmp_path))  # matches the meeting code
    assert not (tmp_path / "out").exists()


def test_session_not_on_the_list_is_processed(tmp_path):
    _, d = _session(tmp_path)
    written = run_session(d, _settings(["standup", "   "], tmp_path))
    assert len(written) == 1 and written[0].exists()
    assert any((d / "streams").glob("*.webm"))


def test_title_from_the_store_meta_counts(tmp_path):
    # A title or code that arrived late is in session.json; the pipeline reads it from there too.
    _, d = _session(tmp_path)
    meta = json.loads((d / "session.json").read_text())
    meta.update(title="Salary review", meeting_code="late-code")
    (d / "session.json").write_text(json.dumps(meta))
    with pytest.raises(SessionExcluded):
        run_session(d, _settings(["late-code"], tmp_path))


def test_main_reports_excluded_on_the_result_line(tmp_path, monkeypatch, capsys):
    _, d = _session(tmp_path)
    monkeypatch.setattr(run_module.config, "load", lambda: _settings(["weekly"], tmp_path))
    assert run_module.main([str(d)]) == 0
    last = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert last == {"outputs": [], "error": None, "hook_errors": [], "excluded": True}


def test_queue_marks_excluded_done_and_late_data_is_dropped(tmp_path):
    store, d = _session(tmp_path)
    store.set_state(SID, "queued")

    queue = JobQueue(store, runner=_excluding_runner(tmp_path), clock=lambda: NOW)
    queue.tick(NOW)
    info = store.get(SID)
    assert info.state == "done" and info.excluded and not info.stale and info.outputs == []

    # Late audio and events for the excluded session are dropped: nothing is stored, nothing reopens.
    assert store.put_chunk(SID, "mic0", 99, T0, b"late", now_ms=NOW + 10) is True
    assert not (d / "streams").exists()
    late = [{"type": "title", "t": T0 + 7000, "title": "Late title"}]
    store.append_events(SID, late, now_ms=NOW + 20, batch_id="late")
    assert not (d / "events.jsonl").exists()
    info = store.get(SID)
    assert info.state == "done" and not info.stale and info.title != "Late title"
    queue.tick(NOW + 10_000_000)
    assert store.get(SID).state == "done"


def test_a_real_pipeline_run_excludes_and_the_session_lists_as_excluded(tmp_path):
    store, d = _session(tmp_path)
    config.save(_settings(["weekly"], tmp_path))
    result = subprocess_runner(d, timeout=120)
    assert result.ok and result.excluded and result.outputs == []
    assert not (d / "streams").exists()
    store.set_state(SID, "done", excluded=result.excluded)
    assert store.get(SID).excluded
    assert store.list(10)[0].model_dump(mode="json")["excluded"] is True


def test_late_data_while_the_excluded_session_is_processing_changes_nothing(tmp_path, caplog):
    store, d = _session(tmp_path)
    store.set_state(SID, "queued")
    unprocessable = []

    def during():
        # The pipeline has decided (audio gone) but the queue has not stored the result yet.
        assert store.get(SID).state == "processing"
        late = [{"type": "directory", "t": T0 + 8000, "entries": [{"participant": "x", "name": "Late"}]}]
        store.append_events(SID, late, now_ms=NOW + 5, batch_id="late-1")
        assert store.put_chunk(SID, "mic0", 50, T0 + 9000, b"late", now_ms=NOW + 6) is True
        assert store.put_chunk(SID, "mic9", 0, T0 + 9000, b"new stream", now_ms=NOW + 7) is True

    queue = JobQueue(
        store,
        runner=_excluding_runner(tmp_path, during),
        clock=lambda: NOW,
        on_unprocessable=unprocessable.append,
    )
    with caplog.at_level("WARNING"):
        queue.tick(NOW)
        queue.tick(NOW + 10_000_000)
    info = store.get(SID)
    assert (info.state, info.excluded, info.stale, info.incomplete) == ("done", True, False, False)
    assert unprocessable == []  # nothing was rewritten as "incomplete"
    assert not [r for r in caplog.records if r.levelname in ("ERROR", "WARNING")], caplog.text
    assert sorted(p.name for p in d.iterdir()) == ["session.json"]  # nothing was stored


def test_a_stale_flag_on_an_excluded_session_is_cleared_without_marking_it_incomplete(tmp_path):
    store, d = _session(tmp_path)
    store.set_state(SID, "queued")
    unprocessable = []

    def during():
        store.set_state(SID, "processing", expect="processing", stale=True)  # data that raced the decision

    queue = JobQueue(
        store,
        runner=_excluding_runner(tmp_path, during),
        clock=lambda: NOW,
        on_unprocessable=unprocessable.append,
    )
    queue.tick(NOW)
    queue.tick(NOW + 10_000_000)
    info = store.get(SID)
    assert (info.state, info.excluded, info.stale, info.incomplete) == ("done", True, False, False)
    assert unprocessable == []


def test_an_excluded_session_cannot_be_retried(tmp_path):
    store, _ = _session(tmp_path)
    store.set_state(SID, "queued")
    queue = JobQueue(store, runner=_excluding_runner(tmp_path), clock=lambda: NOW)
    queue.tick(NOW)
    with pytest.raises(NotRetryable, match="excluded"):
        queue.retry(SID)
    assert store.get(SID).state == "done"


def test_the_decision_is_recorded_before_the_audio_is_deleted(tmp_path, monkeypatch):
    _, d = _session(tmp_path)
    seen = []
    real = store_module.purge_session_files

    def spy(session_dir, keep=("session.json",)):
        seen.append((session_dir / store_module.EXCLUDED_MARKER).exists())
        return real(session_dir, keep)

    monkeypatch.setattr(run_module, "purge_session_files", spy)
    with pytest.raises(SessionExcluded):
        run_session(d, _settings(["weekly"], tmp_path))
    assert seen == [True]
    # A crash between the decision and the queue's bookkeeping: the next run excludes at once, even
    # though the title is no longer on the list.
    with pytest.raises(SessionExcluded):
        run_session(d, _settings([], tmp_path))


def test_an_excluded_session_leaves_no_trace_but_its_bare_record(tmp_path):
    store, d = _session(tmp_path)
    (d / "batches.log").write_text("x\n")
    (d / "pipeline.log").write_text("old failure\n")
    assert store.get(SID).title == "Weekly" and store.get(SID).meeting_code
    store.set_state(SID, "queued")
    queue = JobQueue(store, runner=_excluding_runner(tmp_path), clock=lambda: NOW)
    queue.tick(NOW)

    assert sorted(p.name for p in d.iterdir()) == ["session.json"]
    meta = json.loads((d / "session.json").read_text())
    assert (meta["id"], meta["platform"], meta["state"], meta["excluded"]) == (SID, "meet", "done", True)
    assert meta["title"] == "" and meta["meeting_code"] == "" and meta["outputs"] == []
    assert meta["created_at"] == T0 and meta["ended_at"] is not None
    for text in ("Weekly", "abc-defg-hij", "Alex"):
        assert text not in json.dumps(meta)
    info = store.get(SID)
    assert info.title == "" and info.meeting_code == "" and info.excluded
    # the session list (API and CLI) shows it as excluded, with no title
    shown = store.list(5)[0].model_dump(mode="json")
    assert shown["excluded"] is True and shown["title"] == ""
    assert store.list(5)[0].state == "done"


def test_events_are_read_once_per_run(tmp_path, monkeypatch):
    _, d = _session(tmp_path)
    reads = []
    real = run_module.timeline.load_events
    monkeypatch.setattr(run_module.timeline, "load_events", lambda path: reads.append(path) or real(path))
    run_session(d, _settings(["standup"], tmp_path))  # patterns set, call not on the list: processed
    assert len(reads) == 1


def test_the_cli_lists_an_excluded_session_as_excluded_without_a_title(tmp_path):
    from typer.testing import CliRunner

    from pleed.cli import app

    store, _ = _session(tmp_path)
    store.set_state(SID, "queued")
    JobQueue(store, runner=_excluding_runner(tmp_path), clock=lambda: NOW).tick(NOW)
    out = CliRunner().invoke(app, ["sessions"]).output
    assert SID in out and "excluded" in out and "Weekly" not in out
