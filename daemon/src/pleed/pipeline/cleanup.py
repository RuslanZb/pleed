"""Text clean-up after speech-to-text: Whisper's stock outputs on non-speech and decoding loops.

Whisper hallucinates subtitle credits and sign-offs on silence or noise ("Продолжение
следует", "Thanks for watching"). A sentence is dropped only when it matches one of these
anchored phrases, as whole words: "We lost 200 subscribers" and "Включи субтитры, пожалуйста"
are real speech and stay. A few bare words ("subscribe", "субтитры", "подписывайтесь") are
hallucinations only when they are the whole sentence. Phrases are per language; for an
unknown language (``None``, ``auto`` or one without a list) every list applies.
"""

from __future__ import annotations

import re

__all__ = ["HALLUCINATIONS", "clean", "clean_counted", "collapse_repeats"]


def _compile(*patterns: str) -> tuple[re.Pattern[str], ...]:
    return tuple(re.compile(p, re.IGNORECASE) for p in patterns)


# A sentence that contains a match is dropped. ``\b`` is Unicode-aware for Cyrillic.
HALLUCINATIONS: dict[str, tuple[re.Pattern[str], ...]] = {
    "ru": _compile(
        r"\bпродолжение следует\b",
        r"\bсмотрите продолжение\b",
        r"\bспасибо за просмотр\b",
        r"\bподписывайтесь на (?:мой |наш |этот )?канал\b",
        r"\bредактор субтитров\b",
        r"\bсубтитры\s+(?:сделал|делал|создал|создавал|подогнал|предоставил|добавил)",
        r"\bdimatorzok\b",
    ),
    "en": _compile(
        r"\bthank(?:s| you) for watching\b",
        r"\bplease (?:like and )?subscribe\b",
        r"\blike and subscribe\b",
        r"\bsubscribe to (?:my|our|the|this) channel\b",
        r"\bsubtitles (?:by|made by)\b",
    ),
}

# Dropped only when this is all there is in the sentence.
STANDALONE = _compile(r"^\W*(?:субтитры|подписывайтесь)\W*$", r"^\W*subscribe\W*$")

_SENTENCE_END = re.compile(r"(?<=[.!?…])\s+")


def _patterns(language: str | None) -> tuple[re.Pattern[str], ...]:
    code = (language or "").lower().split("-")[0]
    if code in HALLUCINATIONS:
        return HALLUCINATIONS[code]
    return tuple(p for patterns in HALLUCINATIONS.values() for p in patterns)


def collapse_repeats(text: str, max_rep: int = 3) -> str:
    """Whisper decoding loops ("города города города ...") -> at most ``max_rep`` repeats of any
    one-to-four-word unit."""
    words = text.split()
    for n in (1, 2, 3, 4):
        out: list[str] = []
        i = 0
        while i < len(words):
            unit = words[i : i + n]
            j = i + n
            reps = 1
            while len(unit) == n and words[j : j + n] == unit:
                reps += 1
                j += n
            if reps > max_rep:
                out.extend(unit * max_rep)
                i = j
            else:
                out.append(words[i])
                i += 1
        words = out
    return " ".join(words)


def clean_counted(text: str, language: str | None) -> tuple[str, int]:
    """Like :func:`clean`, also returning how many hallucinated sentences were dropped."""
    patterns = _patterns(language)
    kept: list[str] = []
    dropped = 0
    for sentence in _SENTENCE_END.split(text.strip()):
        if any(p.search(sentence) for p in (*patterns, *STANDALONE)):
            dropped += 1
        else:
            kept.append(sentence)
    return collapse_repeats(" ".join(kept)), dropped


def clean(text: str, language: str | None) -> str:
    """Drop hallucinated sentences, collapse repeat loops, normalise whitespace.

    Empty result means there was nothing real in ``text``.
    """
    return clean_counted(text, language)[0]
