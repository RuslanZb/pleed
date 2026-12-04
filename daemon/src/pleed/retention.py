"""Audio retention.

Only the audio of ``done`` sessions is ever removed: ``streams/`` (which holds the chunks
still waiting behind a gap in ``streams/.pending``). ``events.jsonl`` and ``session.json``
stay, and so does the audio of every session that is not done: a ``failed`` session needs its
audio for a retry.

A session's age is the time since ``done_at``, the server time the queue recorded when the
session became ``done``. Sessions from before ``done_at`` existed fall back to the mtime of
``session.json`` (compared with the caller's ``now_ms``).
"""

from __future__ import annotations

import logging
import shutil
import sys
from pathlib import Path

from pleed.config import Settings
from pleed.store import SessionStore, UnknownSession

log = logging.getLogger(__name__)

DAY_MS = 86_400_000


def sweep(store: SessionStore, settings: Settings, now_ms: int) -> list[str]:
    """Delete the audio of finished sessions that are past retention; return their ids.

    With ``keep_audio = false`` that is every ``done`` session, right away; otherwise those
    done more than ``retention_days`` ago. Idempotent: a session whose audio is gone is not
    reported again.
    """
    recording = settings.recording
    swept: list[str] = []
    for info in store.list(sys.maxsize):
        if info.state != "done" or info.stale:  # a stale session is about to run again
            continue
        try:
            session_dir = store.session_dir(info.id)
            if not recording.keep_audio:
                due = True
            else:
                finished_ms = info.done_at
                if finished_ms is None:
                    finished_ms = (session_dir / "session.json").stat().st_mtime * 1000
                due = now_ms - finished_ms > recording.retention_days * DAY_MS
            if due and _remove_audio(store, info.id, session_dir):
                swept.append(info.id)
        except (UnknownSession, FileNotFoundError):
            continue  # vanished meanwhile
        except OSError:
            log.exception("could not remove the audio of session %s", info.id)
    return swept


def _remove_audio(store: SessionStore, sid: str, session_dir: Path) -> bool:
    targets = [p for p in (session_dir / "streams", session_dir / ".pending") if p.exists() or p.is_symlink()]
    if not targets:
        return False
    if store.get(sid).state != "done":  # a retry may have started since the listing
        return False
    for target in targets:
        if target.is_symlink() or target.is_file():
            target.unlink()
        else:
            shutil.rmtree(target)
    return True
