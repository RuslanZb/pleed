"""The script file and the cue list."""

from __future__ import annotations

import pytest

from scriptfile import (
    CUES_FILE,
    DEFAULT_SCRIPT,
    DOC_FILE,
    OWNER,
    ScriptError,
    clock,
    end_s,
    guest_names,
    load_script,
    parse_script,
    render_cues,
)


def test_script_parses_with_three_speakers_and_increasing_times():
    lines = load_script(DEFAULT_SCRIPT)
    assert guest_names(lines) == ["Анна", "Борис"]
    assert {line.speaker for line in lines} == {"Анна", "Борис", OWNER}
    assert [line.at_s for line in lines] == sorted({line.at_s for line in lines})
    assert 4 * 60 <= lines[-1].at_s <= 6 * 60


def test_phrases_fit_their_slots_by_estimate():
    lines = load_script(DEFAULT_SCRIPT)
    for line, nxt in zip(lines, lines[1:], strict=False):
        assert line.at_s + line.est_seconds + 1 < nxt.at_s, f"{line.speaker} at {line.at_s}s is too long for its slot"


def test_owner_cues_file_is_in_sync_with_the_script():
    assert CUES_FILE.read_text(encoding="utf-8") == render_cues(load_script(DEFAULT_SCRIPT))


@pytest.mark.parametrize(
    "text",
    ["", "# only a comment", "no brackets: text", "[0:70] Анна: слишком много секунд", "[0:10] Анна: a\n[0:10] Борис: b"],
)
def test_bad_scripts_are_refused(text: str):
    with pytest.raises(ScriptError):
        parse_script(text)


def test_end_time_is_the_same_in_the_cues_the_guests_and_the_doc():
    import guests

    lines = load_script(DEFAULT_SCRIPT)
    end = clock(end_s(lines))
    assert f"about {end}" in CUES_FILE.read_text(encoding="utf-8")
    assert f"about {end}" in DOC_FILE.read_text(encoding="utf-8")
    stay = guests.parse_args(["https://meet.google.com/abc-defg-hij"]).seconds
    assert stay == end_s(lines) + 10
    assert f"{stay} s" in DOC_FILE.read_text(encoding="utf-8")
