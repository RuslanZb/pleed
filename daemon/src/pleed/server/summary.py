"""What the sessions list shows of a finished transcript: speakers and attribution coverage.

``speakers`` counts people: an overlap group (it lists ``members``) and the ``unattributed`` pseudo-speaker
are not people, so they are left out of it and of the attribution counts (they only lower the coverage).

Read from the session's ``transcript.json`` (written by the pipeline, another process, atomically) and
kept per file version, so listing sessions does not parse every transcript again.
"""

from __future__ import annotations

import json
import threading
from collections import Counter
from pathlib import Path
from typing import Any

__all__ = ["EMPTY", "TRANSCRIPT_FILENAME", "summary"]

TRANSCRIPT_FILENAME = "transcript.json"  # = pipeline.run.TRANSCRIPT_FILENAME (not imported: heavy)
UNATTRIBUTED_ID = "unattributed"  # = pipeline.timeline.UNATTRIBUTED_ID (not imported: heavy)
ATTRIBUTIONS = ("stream", "signal", "mixed", "unresolved")
EMPTY: dict[str, Any] = {"speakers": None, "coverage": None, "attribution": None}
_CACHE_SIZE = 512

_cache: dict[Path, tuple[tuple[int, int], dict[str, Any]]] = {}
_guard = threading.Lock()


def _is_pseudo(speaker: dict[str, Any]) -> bool:
    """= ``outputs.base.is_pseudo`` on the stored JSON."""
    return bool(speaker.get("members")) or speaker.get("id") == UNATTRIBUTED_ID


def _read(path: Path) -> dict[str, Any]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        speakers = data["speakers"]
        coverage = data["coverage"]
        if not isinstance(speakers, list) or not isinstance(coverage, (int, float)):
            return dict(EMPTY)
        people = [s for s in speakers if isinstance(s, dict) and not _is_pseudo(s)]
        counts = Counter(s.get("attribution", "unresolved") for s in people)
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return dict(EMPTY)
    return {
        "speakers": len(people),
        "coverage": float(coverage),
        "attribution": {name: counts.get(name, 0) for name in ATTRIBUTIONS},
    }


def summary(session_dir: Path) -> dict[str, Any]:
    """``{speakers: int, coverage: 0..1, attribution: {stream, signal, mixed, unresolved}}``, all None
    when the session has no readable transcript."""
    path = session_dir / TRANSCRIPT_FILENAME
    try:
        stat = path.stat()
    except OSError:
        return dict(EMPTY)
    version = (stat.st_mtime_ns, stat.st_size)
    with _guard:
        hit = _cache.get(path)
    if hit is not None and hit[0] == version:
        return dict(hit[1])
    found = _read(path)
    with _guard:
        if len(_cache) >= _CACHE_SIZE:
            _cache.clear()
        _cache[path] = (version, found)
    return dict(found)
