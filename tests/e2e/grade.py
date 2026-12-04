#!/usr/bin/env python3
"""Score a pleed transcript against the end-to-end script.

Usage: python grade.py <transcript.json> [--script script_ru.txt] [--json] [--min-found 0.9]

Every phrase in the script names its speaker ("Говорит Анна, фраза три ..."), so no timing alignment is
needed: each phrase is looked up in the transcript by its words, and the speaker the transcript gives
that text is compared with the speaker the script says.

Matching (Russian, tolerant to speech-to-text errors):
  * text is case-folded, ё -> е, punctuation dropped, number words 0-20 and tens turned into digits
    (Whisper writes "фраза 3", the script says "фраза три");
  * two words match when they are equal, or both are 4+ letters long and their difflib ratio is >= 0.8
    (an inflection or one wrong letter);
  * a phrase is compared with every run of 1-4 consecutive transcript segments (the engine may split a
    phrase or glue two together). Words are aligned in order (longest common subsequence), and a run
    scores token F1 = 2PR/(P+R), P = matched / run words, R = matched / phrase words. A run counts when
    F1 >= 0.6. A segment at either end of a run must hold at least 3 matched words, so a neighbouring
    phrase that merely shares "говорит" and "фраза" never joins a run (pieces under 3 words are ignored);
  * EVERY counting run is judged, not only the best one. A phrase is under the right speaker only when
    all of them are: >= 80 % of the matched words of a guest phrase (100 % for an owner phrase) sit in
    segments of the expected speaker (a guest by exact name, the owner by `is_self`). So the same text
    duplicated under another speaker (echo, bleed), before or after the real one, makes the phrase
    wrong and is reported as `leaked_under`. A guest phrase with 80-99 % under its speaker is right but
    printed as a warning ("partly under ...").

Two different questions, two numbers, both printed:
  * attribution quality = guest phrases under the right speaker / guest phrases FOUND. A phrase the
    engine never produced is a transcription miss, not a misattribution, so it is not in this ratio;
  * recall = phrases found / phrases in the script, separately for guests and for the owner.

Pass needs all of: right speaker >= 99 % of found guest phrases; 0 owner phrases under someone else;
attribution coverage >= 0.95 (the transcript's own `coverage`); guest recall >= 90 %; owner recall
>= 90 %. Owner phrases the engine did not hear are listed as "not heard".
Exit code: 0 pass, 1 fail, 2 unreadable or malformed input.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from dataclasses import asdict, dataclass, field
from difflib import SequenceMatcher
from functools import cache
from pathlib import Path
from typing import Any

from scriptfile import DEFAULT_SCRIPT, Line, ScriptError, load_script

TOKEN_SIMILARITY = 0.8
MATCH_F1 = 0.6
MAX_RUN = 4
MIN_PIECE = 3  # matched words a segment at the end of a run must hold
SPEAKER_SHARE = 0.8  # guest phrase: share of matched words under the expected speaker
OWNER_SHARE = 1.0
TARGET_RIGHT_PCT = 99.0
TARGET_COVERAGE = 0.95
MIN_FOUND = 0.9

_NUMBERS = {
    "ноль": "0", "один": "1", "одна": "1", "два": "2", "две": "2", "три": "3", "четыре": "4", "пять": "5",
    "шесть": "6", "семь": "7", "восемь": "8", "девять": "9", "десять": "10", "одиннадцать": "11",
    "двенадцать": "12", "тринадцать": "13", "четырнадцать": "14", "пятнадцать": "15", "шестнадцать": "16",
    "семнадцать": "17", "восемнадцать": "18", "девятнадцать": "19", "двадцать": "20", "тридцать": "30",
    "сорок": "40", "пятьдесят": "50", "шестьдесят": "60", "семьдесят": "70", "восемьдесят": "80",
    "девяносто": "90",
}  # fmt: skip
_WORD = re.compile(r"[a-zа-я0-9]+")


def normalize(text: str | None) -> list[str]:
    words = _WORD.findall((text or "").casefold().replace("ё", "е"))
    return [_NUMBERS.get(w, w) for w in words]


@cache
def similar(a: str, b: str) -> bool:
    if a == b:
        return True
    if len(a) < 4 or len(b) < 4 or a.isdigit() or b.isdigit():
        return False
    return SequenceMatcher(None, a, b).ratio() >= TOKEN_SIMILARITY


def align(phrase: list[str], run: list[str]) -> list[int | None]:
    """For each phrase word, the index of the run word it is aligned with (longest common subsequence).

    Walking back from the end prefers the latest positions, so a stray word of a neighbouring segment is
    not used when the same word is also in the segment the phrase really sits in.
    """
    n, m = len(phrase), len(run)
    table = [[0] * (m + 1) for _ in range(n + 1)]
    for i in range(1, n + 1):
        for j in range(1, m + 1):
            if similar(phrase[i - 1], run[j - 1]):
                table[i][j] = table[i - 1][j - 1] + 1
            else:
                table[i][j] = max(table[i - 1][j], table[i][j - 1])
    out: list[int | None] = [None] * n
    i, j = n, m
    while i > 0 and j > 0:
        if similar(phrase[i - 1], run[j - 1]) and table[i][j] == table[i - 1][j - 1] + 1:
            out[i - 1] = j - 1
            i, j = i - 1, j - 1
        elif table[i - 1][j] >= table[i][j - 1]:
            i -= 1
        else:
            j -= 1
    return out


@dataclass
class Segment:
    speaker_id: str
    tokens: list[str]


@dataclass
class PhraseResult:
    at_s: int
    text: str
    found: bool = False
    score: float = 0.0
    found_under: str | None = None  # who the best run belongs to
    leaked_under: str | None = None  # who holds a copy of the phrase besides (or instead of) the right speaker
    share: float = 0.0  # share of the best run's matched words under the expected speaker
    right: bool = False


@dataclass
class GuestReport:
    total: int = 0
    found: int = 0
    right: int = 0
    wrong: list[PhraseResult] = field(default_factory=list)
    missing: list[PhraseResult] = field(default_factory=list)
    partial: list[PhraseResult] = field(default_factory=list)  # right, but under 100 %


@dataclass
class Report:
    guests: dict[str, GuestReport]
    owner_total: int
    owner_found: int
    owner_misattributed: int
    owner_wrong: list[PhraseResult]
    owner_missing: list[PhraseResult]
    coverage: float
    incomplete: bool
    min_found: float
    failures: list[str] = field(default_factory=list)

    @property
    def guest_total(self) -> int:
        return sum(g.total for g in self.guests.values())

    @property
    def guest_found(self) -> int:
        return sum(g.found for g in self.guests.values())

    @property
    def guest_right(self) -> int:
        return sum(g.right for g in self.guests.values())

    @property
    def right_speaker_pct(self) -> float:
        return round(100.0 * self.guest_right / self.guest_found, 1) if self.guest_found else 0.0

    @property
    def found_pct(self) -> float:
        return round(100.0 * self.guest_found / self.guest_total, 1) if self.guest_total else 0.0

    @property
    def owner_found_pct(self) -> float:
        return round(100.0 * self.owner_found / self.owner_total, 1) if self.owner_total else 0.0

    @property
    def passed(self) -> bool:
        return not self.failures

    def to_dict(self) -> dict[str, Any]:
        data = asdict(self)
        data.update(
            passed=self.passed,
            guest_total=self.guest_total,
            guest_found=self.guest_found,
            guest_right=self.guest_right,
            right_speaker_pct=self.right_speaker_pct,
            found_pct=self.found_pct,
            owner_found_pct=self.owner_found_pct,
        )
        return data


@dataclass
class Run:
    f1: float
    weight: dict[str, int]  # speaker id -> matched words in this run


def _runs(phrase: list[str], segments: list[Segment]) -> list[Run]:
    """Every run of consecutive segments that matches ``phrase`` (F1 >= MATCH_F1), best first."""
    if not phrase:
        return []
    # only segments with enough of the phrase can end a run
    ends = [k for k, seg in enumerate(segments) if sum(1 for w in phrase if any(similar(w, t) for t in seg.tokens)) >= MIN_PIECE]
    found: list[Run] = []
    for start in ends:
        run_tokens: list[str] = []
        owner: list[int] = []
        for end in range(start, min(start + MAX_RUN, len(segments))):
            run_tokens += segments[end].tokens
            owner += [end] * len(segments[end].tokens)
            if end not in ends or not run_tokens:
                continue
            matched = [m for m in align(phrase, run_tokens) if m is not None]
            if not matched:
                continue
            per_segment: dict[int, int] = {}
            for m in matched:
                per_segment[owner[m]] = per_segment.get(owner[m], 0) + 1
            if per_segment.get(start, 0) < MIN_PIECE or per_segment.get(end, 0) < MIN_PIECE:
                continue
            precision, recall = len(matched) / len(run_tokens), len(matched) / len(phrase)
            f1 = 2 * precision * recall / (precision + recall)
            if f1 < MATCH_F1:
                continue
            weight: dict[str, int] = {}
            for index, count in per_segment.items():
                sid = segments[index].speaker_id
                weight[sid] = weight.get(sid, 0) + count
            found.append(Run(f1, weight))
    return sorted(found, key=lambda r: -r.f1)


def _speaker_names(transcript: dict[str, Any]) -> tuple[dict[str, str], dict[str, list[str]], set[str]]:
    """id -> shown name, id -> normalized name words, ids of the speaker marked as the owner."""
    shown: dict[str, str] = {}
    words: dict[str, list[str]] = {}
    owners: set[str] = set()
    for speaker in transcript.get("speakers") or []:
        sid = speaker["id"]
        shown[sid] = speaker.get("name") or sid
        words[sid] = normalize(speaker.get("name"))
        if speaker.get("is_self"):
            owners.add(sid)
    return shown, words, owners


def grade(transcript: dict[str, Any], script: list[Line], *, min_found: float = MIN_FOUND) -> Report:
    shown, name_words, owner_ids = _speaker_names(transcript)
    raw = sorted(transcript.get("segments") or [], key=lambda s: (s.get("start_ms") or 0, s.get("end_ms") or 0))
    segments = [Segment(s.get("speaker_id") or "", normalize(s.get("text"))) for s in raw]

    def expected_ids(speaker: str, is_owner: bool) -> set[str]:
        if is_owner:
            return owner_ids
        wanted = normalize(speaker)
        return {sid for sid, words in name_words.items() if wanted and words == wanted}

    def name_of(sid: str) -> str:
        return shown.get(sid, sid or "?")

    guests: dict[str, GuestReport] = {}
    owner_wrong: list[PhraseResult] = []
    owner_missing: list[PhraseResult] = []
    owner_total = owner_found = 0

    for line in script:
        result = PhraseResult(line.at_s, line.text)
        runs = _runs(normalize(line.text), segments)
        if runs:
            want = expected_ids(line.speaker, line.is_owner)
            need = OWNER_SHARE if line.is_owner else SPEAKER_SHARE
            result.found, result.score = True, round(runs[0].f1, 3)
            best = runs[0].weight
            result.found_under = name_of(max(best, key=lambda sid: best[sid]))
            result.share = round(sum(n for sid, n in best.items() if sid in want) / sum(best.values()), 3)
            result.right = True
            for run in runs:
                total = sum(run.weight.values())
                if sum(n for sid, n in run.weight.items() if sid in want) < need * total - 1e-9:
                    result.right = False
                    foreign = {sid: n for sid, n in run.weight.items() if sid not in want}
                    result.leaked_under = name_of(max(foreign, key=lambda sid: foreign[sid]))
                    break
        if line.is_owner:
            owner_total += 1
            owner_found += result.found
            if result.found and not result.right:
                owner_wrong.append(result)
            elif not result.found:
                owner_missing.append(result)
            continue
        guest = guests.setdefault(line.speaker, GuestReport())
        guest.total += 1
        if result.found:
            guest.found += 1
            if result.right:
                guest.right += 1
                if result.share < 1.0:
                    guest.partial.append(result)
            else:
                guest.wrong.append(result)
        else:
            guest.missing.append(result)

    report = Report(
        guests=guests,
        owner_total=owner_total,
        owner_found=owner_found,
        owner_misattributed=len(owner_wrong),
        owner_wrong=owner_wrong,
        owner_missing=owner_missing,
        coverage=float(transcript.get("coverage") or 0.0),
        incomplete=bool(transcript.get("incomplete")),
        min_found=min_found,
    )
    gate = round(100 * min_found)
    if report.right_speaker_pct < TARGET_RIGHT_PCT:
        report.failures.append(f"right speaker {report.right_speaker_pct}% < {TARGET_RIGHT_PCT}% of found guest phrases")
    if report.owner_misattributed:
        report.failures.append(f"{report.owner_misattributed} owner phrase(s) attributed to someone else (target 0)")
    if report.coverage < TARGET_COVERAGE:
        report.failures.append(f"coverage {report.coverage} < {TARGET_COVERAGE}")
    if report.guest_total and report.guest_found < min_found * report.guest_total - 1e-9:
        report.failures.append(f"guest phrases found {report.found_pct}% < {gate}%")
    if report.owner_total and report.owner_found < min_found * report.owner_total - 1e-9:
        report.failures.append(f"owner phrases found {report.owner_found_pct}% < {gate}%")
    return report


def _at(p: PhraseResult) -> str:
    return f"[{p.at_s // 60}:{p.at_s % 60:02d}]"


def _wrong_line(p: PhraseResult) -> str:
    under = p.found_under if p.leaked_under is None or p.leaked_under == p.found_under else p.leaked_under
    extra = f" (a copy under {p.leaked_under})" if p.leaked_under and p.leaked_under != p.found_under else ""
    return f"  WRONG   {_at(p)} under {under}{extra}: {p.text}"


def format_report(report: Report) -> str:
    out = []
    for name, g in report.guests.items():
        out.append(f"{name}: {g.found}/{g.total} phrases found, {g.right} under the right speaker")
        out += [_wrong_line(p) for p in g.wrong]
        out += [f"  warning {_at(p)} partly under {p.found_under} ({round(100 * p.share)}% right): {p.text}" for p in g.partial]
        out += [f"  MISSING {_at(p)} {p.text}" for p in g.missing]
    out.append(
        f"owner: {report.owner_found}/{report.owner_total} phrases found, {report.owner_misattributed} attributed to someone else"
    )
    out += [_wrong_line(p) for p in report.owner_wrong]
    out += [f"  not heard {_at(p)} {p.text}" for p in report.owner_missing]
    gate = round(100 * report.min_found)
    out += [
        "",
        f"guests right speaker: {report.guest_right}/{report.guest_found} = {report.right_speaker_pct}%"
        f"  (target >= {TARGET_RIGHT_PCT}%, of the phrases found)",
        f"guest phrases found:  {report.guest_found}/{report.guest_total} = {report.found_pct}%  (gate >= {gate}%)",
        f"owner phrases found:  {report.owner_found}/{report.owner_total} = {report.owner_found_pct}%  (gate >= {gate}%)",
        f"owner misattributed:  {report.owner_misattributed}  (target 0)",
        f"coverage:             {report.coverage}  (target >= {TARGET_COVERAGE})",
        f"incomplete:           {report.incomplete}",
    ]
    out.append("PASS" if report.passed else "FAIL: " + "; ".join(report.failures))
    return "\n".join(out)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Score a pleed transcript against the e2e script.")
    ap.add_argument("transcript", type=Path, help="the transcript .json written by pleed")
    ap.add_argument("--script", type=Path, default=DEFAULT_SCRIPT)
    ap.add_argument("--json", action="store_true", help="machine-readable result on stdout")
    ap.add_argument(
        "--min-found",
        type=float,
        default=MIN_FOUND,
        help="share of the guest phrases, and of the owner phrases, that must be found",
    )
    args = ap.parse_args(argv)
    try:
        transcript = json.loads(args.transcript.read_text(encoding="utf-8"))
        if not isinstance(transcript, dict) or not isinstance(transcript.get("segments"), list):
            raise ValueError("not a pleed transcript (no 'segments' list)")
        script = load_script(args.script)
        report = grade(transcript, script, min_found=args.min_found)
    except (OSError, ValueError, KeyError, TypeError, AttributeError, ScriptError) as exc:
        print(f"grade: {exc!r}" if not str(exc) else f"grade: {exc}", file=sys.stderr)
        return 2
    print(json.dumps(report.to_dict(), ensure_ascii=False, indent=2) if args.json else format_report(report))
    return 0 if report.passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
