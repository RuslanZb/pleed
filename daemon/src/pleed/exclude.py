"""The exclude rule: which calls are never recorded.

The same rule runs in the extension's relay (``isExcluded`` in ``extension/src/content/relay.ts``).
Both implementations are tested against ``tests/fixtures/exclude_cases.json`` so that they cannot
drift apart. The rule:

1. Every text and every pattern is normalized: Unicode NFKC, then lower case (``str.lower()`` here,
   ``toLowerCase()`` in JavaScript; no case *folding*, so ``ß`` does not match ``ss``).
2. A pattern that is empty or consists only of the spaces listed in ``_SPACES`` is ignored. The set is
   written out on both sides (the built-in ``strip()`` and ``trim()`` disagree about U+001C-U+001F,
   U+0085 and U+FEFF). A pattern with other content is used as written, spaces included.
3. A pattern matches when it is a substring of any normalized text (the meeting title, the code).
"""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Iterable

__all__ = ["is_excluded"]

# Tab, line feed, vertical tab, form feed, carriage return, space, and the Unicode spaces that NFKC
# keeps (U+1680, line and paragraph separators, BOM); the others are turned into U+0020 by NFKC.
_SPACES = re.compile("[\t\n\v\f\r   -     　﻿]*")


def _normalize(text: str) -> str:
    return unicodedata.normalize("NFKC", text).lower()


def is_excluded(patterns: Iterable[str], *texts: str) -> bool:
    """Whether any pattern (not blank) is a substring of any of ``texts``, after normalization."""
    haystacks = [_normalize(text) for text in texts]
    for pattern in patterns:
        needle = _normalize(pattern)
        if _SPACES.fullmatch(needle):
            continue
        if any(needle in haystack for haystack in haystacks):
            return True
    return False
