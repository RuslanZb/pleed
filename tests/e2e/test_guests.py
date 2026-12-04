"""The guests' mute check and the order of the log: no browser, a fake page."""

from __future__ import annotations

import re
import threading

import guests


class FakeLocator:
    def __init__(self, page: FakePage, name: re.Pattern[str]):
        self.page, self.name = page, name

    def count(self) -> int:
        return int(self.page.visible(self.name))

    @property
    def first(self) -> FakeLocator:
        return self

    def click(self, timeout: int = 0) -> None:
        if not self.page.visible(self.name):
            raise RuntimeError("no such button")
        if self.page.stuck_clicks > 0:
            self.page.stuck_clicks -= 1
            return  # a tip bubble ate the click
        self.page.mic_on = not self.page.mic_on


class FakeKeyboard:
    def __init__(self, page: FakePage):
        self.page = page

    def press(self, key: str) -> None:
        self.page.shortcuts.append(key)
        self.page.mic_on = not self.page.mic_on


class FakePage:
    def __init__(self, mic_on: bool, stuck_clicks: int = 0, rendered: bool = True):
        self.mic_on, self.stuck_clicks, self.rendered = mic_on, stuck_clicks, rendered
        self.shortcuts: list[str] = []
        self.keyboard = FakeKeyboard(self)

    def visible(self, name: re.Pattern[str]) -> bool:
        if not self.rendered:
            return False
        if name is guests.MIC_OFF:
            return self.mic_on
        if name is guests.MIC_ON:
            return not self.mic_on
        return False  # tips, others

    def get_by_role(self, role: str, name: re.Pattern[str]) -> FakeLocator:
        return FakeLocator(self, name)


def make_guest(**kw) -> guests.Guest:
    return guests.Guest(
        "Анна",
        guests.AUDIO / "anna.wav",
        "https://meet.google.com/abc-defg-hij",
        True,
        5,
        threading.Event(),
        threading.Event(),
        **kw,
    )


def no_sleep(monkeypatch):
    monkeypatch.setattr(guests.time, "sleep", lambda s: None)


def test_a_muted_guest_stays_muted(monkeypatch):
    no_sleep(monkeypatch)
    page = FakePage(mic_on=False)
    assert make_guest()._ensure_muted(page) == "off"
    assert page.mic_on is False


def test_a_mic_that_came_on_at_admission_is_muted_again(monkeypatch):
    no_sleep(monkeypatch)
    page = FakePage(mic_on=True)
    assert make_guest()._ensure_muted(page) == "off"
    assert page.mic_on is False


def test_a_swallowed_click_is_retried_then_the_shortcut_is_used(monkeypatch):
    no_sleep(monkeypatch)
    page = FakePage(mic_on=True, stuck_clicks=3)
    assert make_guest()._ensure_muted(page) == "off"
    assert page.shortcuts and page.mic_on is False


def test_controls_that_never_render_leave_the_state_unknown(monkeypatch):
    no_sleep(monkeypatch)
    assert make_guest()._ensure_muted(FakePage(mic_on=False, rendered=False)) == "unknown"


def test_a_mic_that_cannot_be_muted_is_reported_on(monkeypatch, capsys):
    no_sleep(monkeypatch)
    page = FakePage(mic_on=True, stuck_clicks=99)
    monkeypatch.setattr(page.keyboard, "press", lambda key: None)
    assert make_guest()._ensure_muted(page) == "on"
    assert "WARNING" in capsys.readouterr().out


def test_go_is_logged_only_after_every_mic_state_is_known(monkeypatch, tmp_path, capsys):
    import time

    for name in ("anna.wav", "boris.wav"):
        (tmp_path / name).write_bytes(b"x")

    def fake_run(self: guests.Guest) -> None:
        threading.Event().wait(0.05 if self.name == "Анна" else 0.3)  # a real stagger (time.sleep is patched)
        self.mic_state = "off"
        self.admitted.set()

    monkeypatch.setattr(guests.Guest, "run", fake_run)
    monkeypatch.setattr(guests.time, "sleep", lambda s: time.sleep(0) if s >= 1 else None)
    assert guests.main(["https://meet.google.com/abc-defg-hij", "--audio-dir", str(tmp_path), "--seconds", "0"]) == 0
    out = capsys.readouterr().out
    assert out.index("in the call: Анна (mic off), Борис (mic off)") < out.index("GO")
    assert "WARNING" not in out
