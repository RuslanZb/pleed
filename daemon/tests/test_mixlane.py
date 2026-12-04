"""Mixed lanes: speaker pieces from the platform's activity signal (multi and single)."""

from __future__ import annotations

import random

import pytest

from pleed.pipeline.mixlane import MixPiece, MixSpec, pieces

S = MixSpec
M = S("multi", 350, 1200)
Z = S("single", 800, 700)


def p(sources: str, w0: float, w1: float) -> MixPiece:
    return MixPiece(frozenset(sources), w0, w1)


def named(out: list[MixPiece]) -> list[tuple[set[str], float, float]]:
    return [(set(x.sources), x.w0, x.w1) for x in out if x.sources]


def test_multi_single_run_is_compensated_and_padded():
    out = pieces([(1000, ["A"]), (4000, [])], 0, 10000, M)
    assert out == [p("", 0, 400), p("A", 400, 3050), p("", 3050, 10000)]


def test_multi_quick_handover_goes_to_the_newer_speaker():
    out = pieces([(1000, ["A"]), (4350, ["A", "B"]), (5500, ["B"]), (8000, [])], 0, 20000, M)
    assert named(out) == [({"A"}, 400, 4000), ({"B"}, 4000, 7050)]


def test_multi_real_overlap_is_marked_with_both():
    out = pieces([(1000, ["A"]), (3000, ["A", "B"]), (7000, ["A"]), (9000, [])], 0, 20000, M)
    assert named(out) == [({"A"}, 400, 2650), ({"A", "B"}, 2650, 5800), ({"A"}, 5800, 8050)]


def test_multi_long_overlap_at_a_handover_is_kept():
    out = pieces([(1000, ["A"]), (3000, ["A", "B"]), (6000, ["B"]), (9000, [])], 0, 20000, M)
    assert named(out) == [({"A"}, 400, 2650), ({"A", "B"}, 2650, 4800), ({"B"}, 4800, 8050)]


def test_multi_run_open_at_the_end_is_not_trimmed():
    assert pieces([(1000, ["A"])], 0, 5000, M)[-1] == p("A", 400, 5000)


def test_multi_same_speaker_pause_leaves_a_gap():
    """With on-lag < off-lag (Telemost) a pause shorter than the hangover still leaves a gap."""
    out = pieces([(1000, ["A"]), (3000, []), (3100, ["A"]), (6000, [])], 0, 20000, M)
    assert out[:4] == [p("", 0, 400), p("A", 400, 2050), p("", 2050, 2500), p("A", 2500, 5050)]


def test_multi_same_speaker_runs_that_touch_after_compensation_merge():
    out = pieces([(1000, ["A"]), (3000, []), (3500, ["A"]), (6000, [])], 0, 20000, S("multi", 800, 0))
    assert out == [p("", 0, 100), p("A", 100, 6250), p("", 6250, 20000)]


def test_multi_vad_flicker_never_ends_before_its_raw_onset():
    assert [x for x in pieces([(1000, ["A"]), (1500, [])], 0, 20000, M) if x.sources] == [p("A", 400, 1250)]


def test_single_switch_hands_over_at_the_compensated_switch():
    out = pieces([(1000, ["A"]), (6000, ["B"]), (12000, [])], 0, 20000, Z)
    assert out == [p("", 0, 100), p("A", 100, 5200), p("B", 5200, 11550), p("", 11550, 20000)]


def test_single_flips_become_an_overlap():
    ch = [(1000, ["A"]), (5000, ["B"]), (6000, ["A"]), (7200, ["B"]), (8000, ["A"]), (15000, [])]
    assert named(pieces(ch, 0, 20000, Z)) == [
        ({"A"}, 100, 4200),
        ({"A", "B"}, 4200, 7200),
        ({"A"}, 7200, 14550),
    ]


def test_single_resume_after_silence_never_overlaps_the_previous_run():
    out = pieces([(1000, ["A"]), (3000, []), (3050, ["B"]), (6000, [])], 0, 20000, Z)
    assert [(x.sources, x.w0) for x in out if x.sources][1] == (frozenset({"B"}), 2300)


def test_no_activity_is_one_unattributed_piece():
    assert pieces([], 500, 9000, M) == [p("", 500, 9000)]
    assert pieces([], 500, 9000, Z) == [p("", 500, 9000)]


def test_runs_are_clipped_to_the_stream():
    out = pieces([(-3000, ["A"]), (2000, []), (9500, ["B"])], 0, 10000, M)
    assert out == [p("A", 0, 1050), p("", 1050, 8900), p("B", 8900, 10000)]


COVERAGE_CASES = [
    ([(1000, ["A"]), (4000, [])], 0, 10000, M),
    ([(1000, ["A"]), (4350, ["A", "B"]), (5500, ["B"]), (8000, [])], 0, 20000, M),
    ([(1000, ["A"]), (3000, ["A", "B"]), (7000, ["A"]), (9000, [])], 0, 20000, M),
    ([(1000, ["A"]), (3000, ["A", "B"]), (6000, ["B"]), (9000, [])], 0, 20000, M),
    ([(1000, ["A"])], 0, 5000, M),
    ([(1000, ["A"]), (3000, []), (3100, ["A"]), (6000, [])], 0, 20000, M),
    ([(1000, ["A"]), (3000, []), (3500, ["A"]), (6000, [])], 0, 20000, S("multi", 800, 0)),
    ([(1000, ["A"]), (1500, [])], 0, 20000, M),
    ([(1000, ["A"]), (6000, ["B"]), (12000, [])], 0, 20000, Z),
    ([(1000, ["A"]), (5000, ["B"]), (6000, ["A"]), (7200, ["B"]), (8000, ["A"]), (15000, [])], 0, 20000, Z),
    ([(1000, ["A"]), (3000, []), (3050, ["B"]), (6000, [])], 0, 20000, Z),
    ([], 500, 9000, M),
    ([(-3000, ["A"]), (2000, []), (9500, ["B"])], 0, 10000, M),
    ([(100, ["A", "B", "C"]), (200, ["C"]), (250, []), (260, ["B"])], 0, 1000, M),
    ([(100, ["A"]), (150, ["B"]), (180, ["A"]), (190, []), (195, ["C"])], 0, 1000, Z),
    ([(1000, ["A"]), (5000, []), (5300, ["A"]), (9000, [])], 0, 20000, Z),  # padding closes a short pause
    ([(1000, ["A"]), (5000, []), (5800, ["A"]), (9000, [])], 0, 20000, M),
]


def assert_cover(out: list[MixPiece], start: float, end: float) -> None:
    assert out[0].w0 == start
    assert out[-1].w1 == end
    assert all(x.w0 < x.w1 for x in out)
    assert all(a.w1 == b.w0 for a, b in zip(out, out[1:], strict=False))  # no gaps, no overlaps
    assert all(a.sources != b.sources for a, b in zip(out, out[1:], strict=False))  # neighbours merged
    assert sum(x.w1 - x.w0 for x in out) == pytest.approx(end - start)


@pytest.mark.parametrize(("changes", "start", "end", "spec"), COVERAGE_CASES)
def test_pieces_cover_the_stream_exactly_without_overlap(changes, start, end, spec):
    assert_cover(pieces(changes, start, end, spec), start, end)


@pytest.mark.parametrize("signal", ["multi", "single"])
def test_pieces_cover_random_signals(signal):
    rng = random.Random(20261204)
    for _ in range(500):
        t, changes = rng.uniform(-500, 500), []
        for _ in range(rng.randint(0, 12)):
            t += rng.choice([rng.uniform(1, 600), rng.uniform(600, 4000)])
            if signal == "multi":
                who = sorted(rng.sample("ABC", rng.randint(0, 3)))
            else:
                who = rng.choice([[], ["A"], ["B"], ["C"]])
            changes.append((t, who))
        start = rng.uniform(-200, 300)
        end = max(t, start) + rng.uniform(1, 3000)
        spec = S(signal, rng.choice([0, 350, 800]), rng.choice([0, 700, 1200]))
        assert_cover(pieces(changes, start, end, spec), start, end)


def test_padding_that_closes_a_gap_meets_at_one_point():
    """Both sides of a closed gap end at the same float: no sliver of silence, no overlap."""
    a, b = 128.96899425378118, 425.17284072585437  # a + (b-a)/2 != b - (b-a)/2 in floats
    out = pieces([(100, ["A"]), (a, []), (b, ["B"]), (600, [])], 0, 1000, S("multi", 0, 0))
    assert [x.sources for x in out] == [frozenset(), {"A"}, {"B"}, frozenset()]
    assert out[1].w1 == out[2].w0 == a + (b - a) / 2


def test_single_name_swallowed_by_lag_compensation_is_dropped():
    """B is named for 10 ms; its compensated start and C's both clamp to the end of A's run, so B
    covers no audio of its own and C takes over."""
    out = pieces([(1000, ["A"]), (3000, []), (3050, ["B"]), (3060, ["C"]), (6000, [])], 0, 20000, Z)
    assert named(out) == [({"A"}, 100, 2300), ({"C"}, 2300, 5550)]
