"""The pinned Chrome extension id must be the one the extension's public key produces."""

import base64
import hashlib
import re
from pathlib import Path

import pleed

KEY_FILE = Path(__file__).resolve().parents[2] / "extension" / "key.pub.txt"


def chrome_id(der: bytes) -> str:
    """Chrome's rule: first 16 bytes of sha256(DER public key) as hex, digits 0-9a-f -> letters a-p."""
    return "".join(chr(ord("a") + int(c, 16)) for c in hashlib.sha256(der).hexdigest()[:32])


def test_digit_to_letter_mapping():
    # sha256(b"") = e3b0c442...; e->o, 3->d, b->l, 0->a, c->m, 4->e, 4->e, 2->c
    assert chrome_id(b"")[:8] == "odlameec"


def test_pinned_id_matches_public_key():
    der = base64.b64decode(KEY_FILE.read_text().strip(), validate=True)
    assert der[:4] == b"\x30\x82\x01\x22", "expected a DER SubjectPublicKeyInfo of an RSA-2048 key"
    assert chrome_id(der) == pleed.CHROME_EXTENSION_ID


def test_pinned_id_has_chrome_shape():
    assert re.fullmatch(r"[a-p]{32}", pleed.CHROME_EXTENSION_ID)
