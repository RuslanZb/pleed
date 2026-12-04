"""The scripted call: parsing ``script_ru.txt`` and the printed cue list for the owner.

Shared by make_audio.py (renders the guests), grade.py (looks the phrases up in the transcript) and
the tests. Pure Python, no OS dependency.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass
from pathlib import Path

HERE = Path(__file__).resolve().parent
DEFAULT_SCRIPT = HERE / "script_ru.txt"
CUES_FILE = HERE / "owner_cues.md"
DOC_FILE = HERE.parent.parent / "docs" / "testing.md"
OWNER = "Ведущий"
WORDS_PER_SECOND = 2.4  # rough speaking rate, only for sanity checks and the cue list

_LINE = re.compile(r"^\[(\d+):(\d{2})\]\s*([^:]+?)\s*:\s*(.+?)\s*$")


class ScriptError(ValueError):
    pass


@dataclass(frozen=True)
class Line:
    at_s: int
    speaker: str
    text: str

    @property
    def is_owner(self) -> bool:
        return self.speaker == OWNER

    @property
    def est_seconds(self) -> float:
        return len(self.text.split()) / WORDS_PER_SECOND


def parse_script(text: str) -> list[Line]:
    """Lines look like ``[m:ss] Speaker: text``; ``#`` lines and blank lines are skipped."""
    lines: list[Line] = []
    for number, raw in enumerate(text.splitlines(), start=1):
        if not raw.strip() or raw.lstrip().startswith("#"):
            continue
        match = _LINE.match(raw)
        if match is None:
            raise ScriptError(f"script line {number}: expected '[m:ss] Speaker: text', got {raw!r}")
        minutes, seconds, speaker, body = match.groups()
        if int(seconds) >= 60:
            raise ScriptError(f"script line {number}: seconds must be below 60")
        at_s = int(minutes) * 60 + int(seconds)
        if lines and at_s <= lines[-1].at_s:
            raise ScriptError(f"script line {number}: times must increase")
        lines.append(Line(at_s, speaker, body))
    if not lines:
        raise ScriptError("the script has no lines")
    return lines


def load_script(path: Path | str = DEFAULT_SCRIPT) -> list[Line]:
    return parse_script(Path(path).read_text(encoding="utf-8"))


def guest_names(lines: list[Line]) -> list[str]:
    """Speakers other than the owner, in order of first appearance."""
    seen: list[str] = []
    for line in lines:
        if not line.is_owner and line.speaker not in seen:
            seen.append(line.speaker)
    return seen


def clock(seconds: int) -> str:
    return f"{seconds // 60}:{seconds % 60:02d}"


def end_s(lines: list[Line]) -> int:
    """When the script is over: the last phrase's estimated end, rounded up to 10 s."""
    last = lines[-1]
    return math.ceil((last.at_s + last.est_seconds) / 10) * 10


def render_cues(lines: list[Line]) -> str:
    """The owner's printed cue list: his lines with the time to start reading each."""
    rows = [line for line in lines if line.is_owner]
    out = [
        "# Owner cues",
        "",
        "Generated from `script_ru.txt` by `uv run make_audio.py --cues-only`; do not edit by hand.",
        "",
        "Start the clock when `guests.py` prints `GO`. Read each line aloud at its time, at a normal",
        "pace, then stay silent: the guests speak in the gaps. Times are approximate; being a few",
        "seconds late is fine, talking over a guest is not (wait for the gap).",
        "",
        "| # | At | Read aloud |",
        "|---|----|------------|",
    ]
    for index, line in enumerate(rows, start=1):
        out.append(f"| {index} | {clock(line.at_s)} | {line.text} |")
    out += ["", f"The script ends at about {clock(end_s(lines))}. After your last line, leave the call.", ""]
    return "\n".join(out)
