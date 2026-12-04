"""Grader tests on synthetic transcripts: no network, no macOS, no browser."""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

import grade
from scriptfile import DEFAULT_SCRIPT, OWNER, load_script

LINES = load_script(DEFAULT_SCRIPT)
SPEAKER_IDS = {"Анна": "sp-anna", "Борис": "sp-boris", OWNER: "sp-owner"}


def make_transcript(
    *,
    reassign: dict[int, str] | None = None,
    drop: set[int] = frozenset(),
    text: dict[int, str] | None = None,
    coverage: float = 1.0,
) -> dict:
    """One segment per script line, under the right speaker unless ``reassign`` says otherwise."""
    segments = []
    for i, line in enumerate(LINES):
        if i in drop:
            continue
        who = (reassign or {}).get(i, line.speaker)
        segments.append(
            {
                "speaker_id": SPEAKER_IDS[who],
                "start_ms": line.at_s * 1000,
                "end_ms": line.at_s * 1000 + 5000,
                "text": (text or {}).get(i, line.text),
            }
        )
    return {
        "session_id": "meet-20261204T100000-abcd",
        "platform": "meet",
        "speakers": [
            {"id": "sp-anna", "name": "Анна", "is_self": False, "attribution": "stream"},
            {"id": "sp-boris", "name": "Борис", "is_self": False, "attribution": "stream"},
            {"id": "sp-owner", "name": "Owner Example", "is_self": True, "attribution": "stream"},
        ],
        "segments": segments,
        "coverage": coverage,
    }


def index_of(speaker: str, contains: str) -> int:
    return next(i for i, line in enumerate(LINES) if line.speaker == speaker and contains in line.text)


def test_perfect_transcript_passes():
    report = grade.grade(make_transcript(), LINES)
    assert report.passed
    assert report.guests["Анна"].found == report.guests["Анна"].total == 12
    assert report.guests["Борис"].right == 12
    assert report.right_speaker_pct == 100.0
    assert report.owner_misattributed == 0
    assert report.owner_found == 10
    assert report.owner_found_pct == 100.0
    assert report.failures == []


def test_guest_phrase_under_the_wrong_guest_is_detected():
    i = index_of("Борис", "фраза пять")
    report = grade.grade(make_transcript(reassign={i: "Анна"}), LINES)
    assert not report.passed
    assert report.guests["Борис"].right == 11
    assert report.guests["Борис"].wrong[0].found_under == "Анна"
    assert report.right_speaker_pct < 99
    assert any("right speaker" in f for f in report.failures)


def test_guest_phrase_given_to_the_owner_is_wrong_too():
    i = index_of("Анна", "фраза три")
    report = grade.grade(make_transcript(reassign={i: OWNER}), LINES)
    assert report.guests["Анна"].wrong[0].found_under == "Owner Example"
    assert not report.passed


def test_missing_phrase_is_reported_but_attribution_still_passes():
    i = index_of("Анна", "фраза семь")
    report = grade.grade(make_transcript(drop={i}), LINES)
    assert [p.text for p in report.guests["Анна"].missing] == [LINES[i].text]
    assert report.guests["Анна"].found == 11
    assert report.guests["Анна"].right == 11
    assert report.right_speaker_pct == 100.0
    assert report.passed  # one lost phrase is an STT matter, not an attribution failure


def test_too_many_missing_phrases_fail_the_run():
    drop = {i for i, line in enumerate(LINES) if line.speaker == "Борис"}
    report = grade.grade(make_transcript(drop=drop), LINES)
    assert not report.passed
    assert any("found" in f for f in report.failures)


def test_empty_transcript_fails():
    report = grade.grade({"speakers": [], "segments": [], "coverage": 0.0}, LINES)
    assert not report.passed
    assert report.right_speaker_pct == 0.0


def test_stt_noise_is_tolerated():
    i = index_of("Анна", "фраза три")
    j = index_of("Борис", "фраза двенадцать")
    k = index_of("Борис", "фраза пять")
    noisy = {
        i: "говорит анна фраза 3 утром я пила чай и читала про морские путешествия",
        j: "Говорит Борис, фраза 12. Спасибо всем, на этом моя часть проверки закончена!",
        k: "Говорит Борис фраза пять рецепт простой нужно взять муку яйца молоко и немного сол",
    }
    report = grade.grade(make_transcript(text=noisy), LINES)
    assert report.guests["Анна"].right == 12
    assert report.guests["Борис"].right == 12
    assert report.passed


def test_phrase_split_over_two_segments_is_matched():
    i = index_of("Анна", "фраза девять")
    words = LINES[i].text.split()
    transcript = make_transcript()
    seg = next(s for s in transcript["segments"] if s["text"] == LINES[i].text)
    seg["text"] = " ".join(words[:7])
    transcript["segments"].append({**seg, "text": " ".join(words[7:]), "start_ms": seg["start_ms"] + 3000})
    transcript["segments"].sort(key=lambda s: s["start_ms"])
    report = grade.grade(transcript, LINES)
    assert report.guests["Анна"].right == 12


def test_phrase_split_between_two_speakers_is_not_right():
    i = index_of("Анна", "фраза девять")
    words = LINES[i].text.split()
    transcript = make_transcript()
    seg = next(s for s in transcript["segments"] if s["text"] == LINES[i].text)
    seg["text"] = " ".join(words[:5])
    transcript["segments"].append(
        {**seg, "speaker_id": "sp-boris", "text": " ".join(words[5:]), "start_ms": seg["start_ms"] + 3000}
    )
    transcript["segments"].sort(key=lambda s: s["start_ms"])
    report = grade.grade(transcript, LINES)
    assert report.guests["Анна"].right == 11
    assert not report.passed


def test_owner_line_given_to_someone_else_is_counted():
    i = index_of(OWNER, "фраза четыре")
    report = grade.grade(make_transcript(reassign={i: "Борис"}), LINES)
    assert report.owner_misattributed == 1
    assert report.owner_wrong[0].found_under == "Борис"
    assert not report.passed
    assert any("owner" in f for f in report.failures)


def test_owner_line_that_stt_lost_is_not_a_misattribution():
    i = index_of(OWNER, "фраза четыре")
    report = grade.grade(make_transcript(drop={i}), LINES)
    assert report.owner_misattributed == 0
    assert report.owner_found == 9
    assert [p.text for p in report.owner_missing] == [LINES[i].text]
    assert report.passed  # 9 of 10 is exactly the 90 % owner recall gate


def test_two_owner_lines_lost_fail_the_owner_recall_gate():
    drop = {index_of(OWNER, "фраза четыре"), index_of(OWNER, "фраза пять")}
    report = grade.grade(make_transcript(drop=drop), LINES)
    assert report.owner_found == 8
    assert report.owner_misattributed == 0
    assert not report.passed
    assert any("owner phrases found" in f for f in report.failures)


def test_all_owner_lines_lost_fails():
    drop = {i for i, line in enumerate(LINES) if line.is_owner}
    report = grade.grade(make_transcript(drop=drop), LINES)
    assert report.owner_found == 0
    assert report.owner_found_pct == 0.0
    assert not report.passed
    assert any("owner phrases found" in f for f in report.failures)


def test_guest_recall_gate_is_90_percent():
    # 24 guest phrases: 22 of 24 found = 91.7 % passes, 21 of 24 = 87.5 % fails
    guests = [i for i, line in enumerate(LINES) if not line.is_owner]
    assert len(guests) == 24
    assert grade.grade(make_transcript(drop=set(guests[:2])), LINES).passed
    report = grade.grade(make_transcript(drop=set(guests[:3])), LINES)
    assert not report.passed
    assert report.right_speaker_pct == 100.0
    assert any("guest phrases found" in f for f in report.failures)


def test_report_prints_both_numbers():
    text = grade.format_report(grade.grade(make_transcript(), LINES))
    assert "guests right speaker:" in text
    assert "guest phrases found:" in text
    assert "owner phrases found:" in text
    assert "owner misattributed:" in text


def test_duplicate_of_a_phrase_under_a_wrong_speaker_is_detected():
    for who, other in (("Анна", "Борис"), (OWNER, "Борис"), ("Борис", OWNER)):
        for where in ("before", "after"):
            i = index_of(who, "фраза пять" if who != OWNER else "фраза четыре")
            transcript = make_transcript()
            at = LINES[i].at_s * 1000
            transcript["segments"].append(
                {
                    "speaker_id": SPEAKER_IDS[other],
                    "start_ms": at - 1500 if where == "before" else at + 2500,
                    "end_ms": at - 100 if where == "before" else at + 5500,
                    "text": LINES[i].text,
                }
            )
            report = grade.grade(transcript, LINES)
            assert not report.passed, (who, where)
            wrong = report.owner_wrong if who == OWNER else report.guests[who].wrong
            assert len(wrong) == 1, (who, where)
            assert wrong[0].leaked_under == ("Owner Example" if other == OWNER else other), (who, where)


def test_duplicate_under_the_same_speaker_is_fine():
    i = index_of("Анна", "фраза пять")
    transcript = make_transcript()
    at = LINES[i].at_s * 1000
    transcript["segments"].append({**transcript["segments"][i], "start_ms": at + 2500, "end_ms": at + 5500})
    report = grade.grade(transcript, LINES)
    assert report.passed
    assert report.guests["Анна"].wrong == []


def split_phrase(transcript: dict, i: int, keep: int, other: str) -> None:
    """The first ``keep`` words of phrase i stay with its speaker, the rest goes to ``other``."""
    words = LINES[i].text.split()
    seg = next(s for s in transcript["segments"] if s["text"] == LINES[i].text)
    seg["text"] = " ".join(words[:keep])
    transcript["segments"].append(
        {**seg, "speaker_id": SPEAKER_IDS[other], "text": " ".join(words[keep:]), "start_ms": seg["start_ms"] + 3000}
    )
    transcript["segments"].sort(key=lambda s: s["start_ms"])


def test_guest_split_at_the_speaker_share_boundary():
    i = index_of("Анна", "фраза девять")
    assert len(LINES[i].text.split()) == 15  # 12 of 15 words is exactly SPEAKER_SHARE
    ok = make_transcript()
    split_phrase(ok, i, 12, "Борис")
    report = grade.grade(ok, LINES)
    assert report.guests["Анна"].right == 12
    assert report.passed
    partial = report.guests["Анна"].partial
    assert len(partial) == 1 and partial[0].share == 0.8
    assert "partly" in grade.format_report(report)

    bad = make_transcript()
    split_phrase(bad, i, 11, "Борис")
    report = grade.grade(bad, LINES)
    assert report.guests["Анна"].right == 11
    assert not report.passed


def test_owner_phrase_needs_the_whole_phrase_under_the_owner():
    i = index_of(OWNER, "фраза шесть")
    transcript = make_transcript()
    split_phrase(transcript, i, len(LINES[i].text.split()) - 3, "Борис")
    report = grade.grade(transcript, LINES)
    assert report.owner_misattributed == 1
    assert not report.passed


def test_neighbouring_phrases_do_not_count_as_leaks():
    # the perfect transcript has 34 neighbouring segments sharing "Говорит", "фраза" and so on
    report = grade.grade(make_transcript(), LINES)
    assert all(g.wrong == [] for g in report.guests.values())
    assert report.owner_wrong == []


def test_null_fields_do_not_crash():
    transcript = make_transcript()
    transcript["segments"][0]["text"] = None
    transcript["segments"][1]["speaker_id"] = None
    transcript["speakers"][0]["name"] = None
    transcript["coverage"] = None
    report = grade.grade(transcript, LINES)
    assert report.coverage == 0.0
    assert not report.passed


def test_null_top_level_fields_do_not_crash():
    report = grade.grade({"speakers": None, "segments": None, "coverage": None}, LINES)
    assert not report.passed


@pytest.mark.parametrize(
    "bad",
    [
        {"segments": [1, 2]},
        {"segments": [{"text": "x"}], "speakers": [3]},
        {"segments": [], "coverage": "lots"},
        {"segments": [{"text": ["a"]}]},
        [],
    ],
)
def test_malformed_input_exits_2_without_a_traceback(bad, tmp_path: Path, capsys: pytest.CaptureFixture[str]):
    path = tmp_path / "bad.json"
    path.write_text(json.dumps(bad), encoding="utf-8")
    assert grade.main([str(path)]) == 2
    assert capsys.readouterr().err.startswith("grade:")


def test_guest_name_must_match_exactly_not_as_a_subset():
    transcript = make_transcript()
    transcript["speakers"][1]["name"] = "Анна Борис"
    report = grade.grade(transcript, LINES)
    assert report.guests["Борис"].right == 0
    assert report.guests["Анна"].right == 12
    assert not report.passed


def test_name_match_ignores_case_and_yo_and_spacing():
    transcript = make_transcript()
    transcript["speakers"][0]["name"] = "  АННА "
    assert grade.grade(transcript, LINES).passed


def test_low_coverage_fails():
    report = grade.grade(make_transcript(coverage=0.9), LINES)
    assert not report.passed
    assert report.coverage == 0.9
    assert any("coverage" in f for f in report.failures)


def test_coverage_exactly_at_target_passes():
    assert grade.grade(make_transcript(coverage=0.95), LINES).passed


def test_a_guest_missing_from_the_speaker_list_is_all_wrong():
    transcript = make_transcript()
    transcript["speakers"] = [s for s in transcript["speakers"] if s["id"] != "sp-boris"]
    report = grade.grade(transcript, LINES)
    assert report.guests["Борис"].right == 0
    assert not report.passed


def test_normalize_folds_case_yo_punctuation_and_numbers():
    assert grade.normalize("Фраза 3: ЕЩЁ, «ТРИ»!") == ["фраза", "3", "еще", "3"]
    assert grade.normalize("фраза двенадцать") == ["фраза", "12"]
    assert grade.normalize("") == []


def test_main_exit_codes_and_json(tmp_path: Path, capsys: pytest.CaptureFixture[str]):
    good = tmp_path / "good.json"
    good.write_text(json.dumps(make_transcript()), encoding="utf-8")
    assert grade.main([str(good)]) == 0
    assert "PASS" in capsys.readouterr().out

    bad = tmp_path / "bad.json"
    bad.write_text(json.dumps(make_transcript(coverage=0.5)), encoding="utf-8")
    assert grade.main([str(bad), "--json"]) == 1
    data = json.loads(capsys.readouterr().out)
    assert data["passed"] is False
    assert data["coverage"] == 0.5
    assert data["owner_misattributed"] == 0
    assert data["owner_found_pct"] == 100.0
    assert set(data["guests"]) == {"Анна", "Борис"}


def test_main_reports_unreadable_input(tmp_path: Path, capsys: pytest.CaptureFixture[str]):
    assert grade.main([str(tmp_path / "missing.json")]) == 2
    broken = tmp_path / "broken.json"
    broken.write_text("{not json", encoding="utf-8")
    assert grade.main([str(broken)]) == 2
    assert "grade:" in capsys.readouterr().err


def test_the_real_script_labels_every_phrase_with_its_speaker():
    pattern = {"Анна": "Говорит Анна, фраза", "Борис": "Говорит Борис, фраза", OWNER: "Говорит ведущий, фраза"}
    for line in LINES:
        assert line.text.startswith(pattern[line.speaker]), line
    assert re.search(r"\d", " ".join(line.text for line in LINES)) is None, "spell numbers out: TTS reads them in its own way"


def test_owner_needs_100_percent_where_a_guest_needs_80():
    # 20 words, 16 under the speaker (80 %): fine for a guest, not for the owner
    text = (
        "Говорит {n}, фраза один. Сегодня мы проверяем запись звонка отдельно для каждого участника "
        "и смотрим на результат внимательно чтобы ничего"
    )
    assert len(text.format(n="Анна").split()) == 20
    for speaker, owner_speaker in (("Анна", False), (OWNER, True)):
        line = grade.Line(5, speaker, text.format(n="Анна" if not owner_speaker else "ведущий"))
        words = line.text.split()
        segments = [
            {
                "speaker_id": "sp-anna" if not owner_speaker else "sp-owner",
                "start_ms": 0,
                "end_ms": 4000,
                "text": " ".join(words[:16]),
            },
            {"speaker_id": "sp-boris", "start_ms": 4000, "end_ms": 6000, "text": " ".join(words[16:])},
        ]
        transcript = {**make_transcript(), "segments": segments}
        report = grade.grade(transcript, [line])
        if owner_speaker:
            assert report.owner_misattributed == 1
        else:
            assert report.guests["Анна"].right == 1
            assert len(report.guests["Анна"].partial) == 1
