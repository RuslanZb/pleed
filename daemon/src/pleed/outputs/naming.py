"""File names of the outputs: placeholders, sanitizing, uniqueness."""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Callable, Iterator
from datetime import datetime

from pleed.model import Transcript

__all__ = ["MAX_NAME_CHARS", "PLACEHOLDERS", "candidates", "render_filename"]

MAX_NAME_CHARS = 120  # whole file name, extension included
MAX_NAME_BYTES = 240  # file systems cap a name at 255 bytes, and an emoji is up to 4 of them
PLACEHOLDERS = ("date", "time", "platform", "title", "code", "session")
_UNSAFE = re.compile(r'[\x00-\x1f\x7f-\x9f<>:"/\\|?*]')
_RESERVED = {
    "con",
    "prn",
    "aux",
    "nul",
    "conin$",
    "conout$",
    *(f"com{i}" for i in "123456789¹²³"),
    *(f"lpt{i}" for i in "123456789¹²³"),
}
_FALLBACK = "transcript"


def _clean(text: str) -> str:
    """Make ``text`` safe as part of a file name (never a separator, never hidden or blank)."""
    # no format/bidi controls (a right-to-left override can fake an extension), no lone surrogates
    text = "".join(ch for ch in text if unicodedata.category(ch) not in ("Cf", "Cs"))
    text = unicodedata.normalize("NFC", _UNSAFE.sub(" ", text))
    return " ".join(text.split()).strip(" .")


def _clip(text: str, chars: int) -> str:
    chars = max(chars, 0)
    text = text[:chars]
    while text and len(text.encode("utf-8")) > MAX_NAME_BYTES:
        text = text[:-1]
    return text.rstrip(" .")


def _values(transcript: Transcript) -> dict[str, Callable[[], str]]:
    def started() -> datetime:
        return datetime.fromtimestamp(transcript.started_at / 1000)  # the machine's local zone

    return {
        "date": lambda: started().strftime("%Y-%m-%d"),
        "time": lambda: started().strftime("%H%M"),
        "platform": lambda: transcript.platform,
        "title": lambda: transcript.title,
        "code": lambda: transcript.meeting_code,
        "session": lambda: transcript.session_id,
    }


def render_filename(template: str, transcript: Transcript, ext: str) -> str:
    """Expand ``template`` for ``transcript``; the result is a valid file name of at most
    ``MAX_NAME_CHARS`` characters, extension included. Unknown placeholders raise ``ValueError``."""
    values = _values(transcript)

    def expand(match: re.Match[str]) -> str:
        key = match.group(1)
        if key not in values:
            raise ValueError(
                f"unknown placeholder {{{key}}} in filename template (use: {', '.join(PLACEHOLDERS)})"
            )
        return _clean(values[key]())

    stem = _clean(re.sub(r"\{(\w+)\}", expand, template))
    # Windows reserves the part before the first dot, with any extension: "NUL.backup" is NUL too
    if not stem or stem.split(".")[0].rstrip(" ").lower() in _RESERVED:
        stem = f"{_FALLBACK} {stem}".strip()
    suffix = f".{ext}"
    return _clip(stem, MAX_NAME_CHARS - len(suffix)) + suffix


def candidates(name: str) -> Iterator[str]:
    """``name``, then ``name (2)``, ``name (3)`` ... (before the extension, within ``MAX_NAME_CHARS``)."""
    yield name
    stem, dot, ext = name.rpartition(".")
    n = 1
    while True:
        n += 1
        tail = f" ({n})"
        yield _clip(stem, MAX_NAME_CHARS - len(tail) - len(dot + ext)) + tail + dot + ext
