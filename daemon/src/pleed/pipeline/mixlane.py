"""Mixed lanes: cut a lane that carries several people into speaker pieces.

A mixed lane (Telemost server mix, Zoom WASM mix) has no per-person audio; the platform's own
speaking signal says who is audible. Two kinds of signal share one path:

* ``multi``: each change lists everyone audible (Telemost slot VAD), so overlaps are visible;
* ``single``: each change names at most one person (Zoom active speaker), so an overlap shows
  only as quick flips between people.

The signal is late: it turns on ``on_lag_ms`` after the speech starts and off ``off_lag_ms``
after it stops, so every run is moved back by those lags. Attribution is by construction only:
a stretch the signal names nobody for is a piece with no sources (unattributed), a stretch it
names several people for is one piece listing all of them (overlap). Nothing is split or
resolved by voice.
"""

from __future__ import annotations

from collections import Counter, defaultdict
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Literal

__all__ = ["FLIP_MS", "HANDOVER_MS", "MixPiece", "MixSpec", "pieces"]

# multi: an overlap this short where the newer speaker outlasts the older one is a handover
HANDOVER_MS = 700.0
# single: runs shorter than this, back to back, alternating people = a flip cluster
FLIP_MS = 2000.0


@dataclass(frozen=True)
class MixSpec:
    signal: Literal["multi", "single"]
    on_lag_ms: float
    off_lag_ms: float


@dataclass(frozen=True)
class MixPiece:
    sources: frozenset[str]  # empty = nobody named (unattributed); 2+ = overlap
    w0: float
    w1: float


@dataclass
class _Run:
    sources: frozenset[str]
    w0: float
    w1: float


Changes = Sequence[tuple[float, Sequence[str]]]


def pieces(
    changes: Changes, start_ms: float, end_ms: float, spec: MixSpec, *, pad_ms: float = 250.0
) -> list[MixPiece]:
    """Speaker pieces of a mixed lane that lives from ``start_ms`` to ``end_ms``.

    ``changes`` are ``(t, sources audible from t on)`` in signal time. The result is sorted,
    non-overlapping and covers ``[start_ms, end_ms]`` exactly; neighbours never share a source set.
    """
    if end_ms <= start_ms:
        return []
    ordered = sorted(changes, key=lambda c: c[0])  # stable: same-time changes keep their order
    if spec.signal == "multi":
        runs = _multi_runs(ordered, start_ms, end_ms, spec)
    else:
        runs = _single_runs(ordered, start_ms, end_ms, spec)
    return _cover(_sweep(runs), start_ms, end_ms, pad_ms)


def _clip(runs: list[_Run], start_ms: float, end_ms: float) -> list[_Run]:
    out = []
    for r in runs:
        r.w0, r.w1 = max(r.w0, start_ms), min(r.w1, end_ms)
        if r.w1 > r.w0:
            out.append(r)
    return out


def _multi_runs(changes: Changes, start_ms: float, end_ms: float, spec: MixSpec) -> list[_Run]:
    since: dict[str, float] = {}  # source -> raw onset of its open run
    raw: list[tuple[str, float, float, bool]] = []  # (source, t_on, t_off, closed_by_signal)
    for t, sources in changes:
        now = set(sources)
        for src in [s for s in since if s not in now]:
            raw.append((src, since.pop(src), t, True))
        for src in sources:
            since.setdefault(src, t)
    raw.extend((src, t_on, end_ms, False) for src, t_on in since.items())

    runs = []
    for src, t_on, t_off, closed in raw:
        w0 = max(start_ms, t_on - spec.on_lag_ms)
        w1 = max(t_off - spec.off_lag_ms if closed else t_off, t_on)  # a flicker never ends before its onset
        runs.append(_Run(frozenset({src}), w0, w1))
    runs = _merge_same_source(_clip(runs, start_ms, end_ms))
    _hand_over(runs)
    return runs


def _merge_same_source(runs: list[_Run]) -> list[_Run]:
    """Runs of one source that overlap or touch become one."""
    by_source: dict[frozenset[str], list[_Run]] = defaultdict(list)
    for r in sorted(runs, key=lambda r: (r.w0, r.w1)):
        mine = by_source[r.sources]
        if mine and r.w0 <= mine[-1].w1:
            mine[-1].w1 = max(mine[-1].w1, r.w1)
        else:
            mine.append(r)
    return sorted((r for rs in by_source.values() for r in rs), key=lambda r: (r.w0, r.w1))


def _hand_over(runs: list[_Run]) -> None:
    """A short overlap where the newer speaker outlasts the older one belongs to the newer speaker
    (``runs`` sorted by start)."""
    for i, a in enumerate(runs):
        for b in runs[i + 1 :]:
            if b.w0 >= a.w1:
                break  # later runs start later still
            if b.sources != a.sources and a.w0 < b.w0 and a.w1 <= b.w1 and a.w1 - b.w0 <= HANDOVER_MS:
                a.w1 = b.w0


def _single_runs(changes: Changes, start_ms: float, end_ms: float, spec: MixSpec) -> list[_Run]:
    runs: list[_Run] = []
    cur: _Run | None = None
    last_end = start_ms
    for t, sources in changes:
        named = frozenset(sources)
        if cur is not None and named == cur.sources:
            continue
        if not named:
            if cur is not None:
                cur.w1 = max(t - spec.off_lag_ms, cur.w0)
                last_end = cur.w1
                runs.append(cur)
                cur = None
            continue
        w0 = max(t - spec.on_lag_ms, last_end, start_ms)
        if cur is not None:  # the new speaker's start ends the previous one
            w0 = max(w0, cur.w0)
            cur.w1 = last_end = w0
            runs.append(cur)
        cur = _Run(named, w0, w0)
    if cur is not None:
        cur.w1 = max(end_ms, cur.w0)
        runs.append(cur)
    return _flip_clusters(_clip(runs, start_ms, end_ms))


def _flip_clusters(runs: list[_Run]) -> list[_Run]:
    """Back-to-back short runs alternating between people (an overlap seen through a one-name
    signal) become one run that lists all of them."""

    def short(r: _Run) -> bool:
        return r.w1 - r.w0 < FLIP_MS

    out: list[_Run] = []
    i = 0
    while i < len(runs):
        j = i
        if short(runs[i]):
            while j + 1 < len(runs) and short(runs[j + 1]) and runs[j + 1].w0 == runs[j].w1:
                j += 1
        group = runs[i : j + 1]
        members = frozenset().union(*(r.sources for r in group))
        if len(group) > 1 and len(members) > 1:
            out.append(_Run(members, group[0].w0, group[-1].w1))
        else:
            out.extend(group)
        i = j + 1
    return out


def _sweep(runs: list[_Run]) -> list[MixPiece]:
    """Elementary intervals labelled with the sources covering them; silence left out, equal
    neighbours merged."""
    deltas: dict[float, Counter[str]] = defaultdict(Counter)
    for r in runs:
        for src in r.sources:
            deltas[r.w0][src] += 1
            deltas[r.w1][src] -= 1
    points = sorted(deltas)
    active: Counter[str] = Counter()
    out: list[MixPiece] = []
    for a, b in zip(points, points[1:], strict=False):
        active.update(deltas[a])
        label = frozenset(s for s, n in active.items() if n > 0)
        if not label:
            continue
        if out and out[-1].sources == label and out[-1].w1 == a:
            out[-1] = MixPiece(label, out[-1].w0, b)
        else:
            out.append(MixPiece(label, a, b))
    return out


def _cover(named: list[MixPiece], start_ms: float, end_ms: float, pad_ms: float) -> list[MixPiece]:
    """Pad the edges that border silence (half the gap at most), fill every gap with an
    unattributed piece, and merge neighbours the padding brought together with equal sources."""
    if not named:
        return [MixPiece(frozenset(), start_ms, end_ms)]
    # Edges of each gap, computed once per gap so both sides of a closed gap meet exactly.
    w0s = [named[0].w0 - min(pad_ms, (named[0].w0 - start_ms) / 2)]
    w1s: list[float] = []
    for left, right in zip(named, named[1:], strict=False):
        gap = right.w0 - left.w1
        if gap <= 2 * pad_ms:
            w1s.append(left.w1 + gap / 2)
            w0s.append(w1s[-1])
        else:
            w1s.append(left.w1 + pad_ms)
            w0s.append(right.w0 - pad_ms)
    w1s.append(named[-1].w1 + min(pad_ms, (end_ms - named[-1].w1) / 2))

    out: list[MixPiece] = []
    cursor = start_ms
    for piece, w0, w1 in zip(named, w0s, w1s, strict=True):
        if w0 > cursor:
            out.append(MixPiece(frozenset(), cursor, w0))
        if out and out[-1].sources == piece.sources and out[-1].w1 == w0:
            out[-1] = MixPiece(piece.sources, out[-1].w0, w1)
        else:
            out.append(MixPiece(piece.sources, w0, w1))
        cursor = w1
    if cursor < end_ms:
        out.append(MixPiece(frozenset(), cursor, end_ms))
    return out
