"""Zoom guest: join flow and URL helpers (the web client at app.zoom.us/wc, «Join from your browser»)."""

from __future__ import annotations

import re
import time

import fakemic

# unverified (Vexa selectors; we saw only the name field and Join in the probe); pin at the first live run
NAME_INPUT = "#input-for-name, #inputname"
JOIN_BUTTON = "button.preview-join-button"
# unverified (guessed, not seen in the probe); pin at the first live run
IN_MEETING = 'button[aria-label="Leave"], button.footer__leave-btn'
JOIN_AUDIO = "button.join-audio-by-voip__join-btn"
#: the audio dialog renders a moment after the footer; without it the guest sits in the meeting silent
JOIN_AUDIO_WAIT_S = 10
CAPTCHA_CHALLENGE = 'iframe[src*="recaptcha/api2/bframe"], iframe[title*="recaptcha challenge" i]'
JOINING = re.compile(r"joining meeting", re.I)

# the same three patterns as BOT_WALL_TEXTS in extension/src/page/adapters/zoom/dom.ts: keep them in sync
BOT_WALL_TEXTS = (
    re.compile(r"automated bots aren.t allowed", re.I),
    re.compile(r"detected you may be a bot", re.I),
    re.compile(r"must use zoom rtms", re.I),
)

#: seen live: the first load can hang on «Joining Meeting…» until a reload; the second load auto-rejoins
JOIN_HANG_S = 60

STEP_TIMEOUT_MS = 30_000
OPTIONAL_TIMEOUT_MS = 3_000

_MEETING = re.compile(r"^(?:https?://)?(?:[a-z0-9-]+\.)*zoom\.us/(?:j|wc)/(\d+)(?:/(?:join|start))?/?(?:\?(.*))?$", re.I)


def web_join_url(url: str) -> str:
    """`zoom.us/j/<id>?pwd=...` or `<org>.zoom.us/j/...` -> `https://app.zoom.us/wc/<id>/join?pwd=...`."""
    match = _MEETING.match(url.strip().split("#")[0])
    if not match:
        raise ValueError(f"not a Zoom meeting link: {url!r}")
    meeting_id, query = match.groups()
    pwd = re.search(r"(?:^|&)pwd=([^&]+)", query or "")
    return f"https://app.zoom.us/wc/{meeting_id}/join" + (f"?pwd={pwd.group(1)}" if pwd else "")


BOT_WALL_ERROR = "this meeting blocks automated guests: use a meeting from your own account"
CAPTCHA_ERROR = "captcha: join this guest by hand"


def bot_wall_in(texts) -> bool:
    """True when any of the frames' texts is one of Zoom's anti-bot walls."""
    return any(pattern.search(text) for text in texts for pattern in BOT_WALL_TEXTS)


def _blocked(page) -> None:
    """Raise when the captcha or the bot wall shows in ANY frame; the callers check it before the hang branch."""
    frames = page.frames  # the top document included: the web client may render inside `iframe#webclient`
    for frame in frames:
        try:
            captcha = frame.locator(CAPTCHA_CHALLENGE).first.is_visible()
        except Exception:  # a frame that navigated away or is detached
            continue
        if captcha:
            raise RuntimeError(CAPTCHA_ERROR)
    texts = []
    for frame in frames:
        try:
            texts.append(frame.locator("body").inner_text(timeout=500))
        except Exception:  # the frame is navigating
            continue
    if bot_wall_in(texts):
        raise RuntimeError(BOT_WALL_ERROR)


def _join_audio(page, name: str, wait_s: float) -> bool:
    """Click «Join Audio by Computer» once it shows (waiting up to `wait_s`); True when clicked.

    With `wait_s` > 0 and no button in time it says so loudly (a silent guest) and returns False."""
    deadline = time.monotonic() + wait_s
    while True:
        if page.locator(JOIN_AUDIO).first.count():
            try:
                page.locator(JOIN_AUDIO).first.click(timeout=OPTIONAL_TIMEOUT_MS)
                return True
            except Exception:
                pass  # the dialog was still animating: try again until the deadline
        if time.monotonic() >= deadline:
            if wait_s > 0:
                print(f"guest {name}: no Join Audio button \N{EM DASH} this guest may be silent", flush=True)
            return False
        time.sleep(1)


def join(page, name: str, timeout_s: int) -> None:
    """From the opened join page to the meeting (meeting UI AND a connected peer connection). The host admits by hand.

    Reloads once when «Joining Meeting…» is still shown after JOIN_HANG_S, then gives up."""
    deadline = time.monotonic() + timeout_s
    reloaded = False
    submitted = False
    audio_joined = False
    said = False
    since = fakemic.mark_now(page)  # refreshed at the Join click: only a peer connection created after it is media
    hang_since: float | None = None
    while True:
        _blocked(page)
        now = time.monotonic()
        if page.locator(IN_MEETING).first.count():
            # try the audio dialog on every pass until it is clicked: it can show up only after the host admits the guest
            # (and the audio peer connection may need that click); the meeting UI alone is not «admitted»
            audio_joined = audio_joined or _join_audio(page, name, 0)
            reports = fakemic.peer_reports(page, since)
            if fakemic.admitted_with_media(True, fakemic.connected_frames(reports)):
                if not audio_joined:  # media is up but the dialog has not shown: give it its normal wait, then say so
                    _join_audio(page, name, JOIN_AUDIO_WAIT_S)
                return
            if not said:
                said = True
                print(f"guest {name}: meeting UI shown, waiting for media: {fakemic.describe_peers(reports)}", flush=True)
            if now > deadline:
                raise RuntimeError(
                    "zoom: not in the meeting in time (the meeting UI is shown but no media is connected: "
                    f"{fakemic.describe_peers(reports)})"
                )
            time.sleep(1)
            continue
        if page.get_by_text(JOINING).first.count():
            hang_since = now if hang_since is None else hang_since
            if now - hang_since >= JOIN_HANG_S:
                if reloaded:
                    raise RuntimeError("zoom join hung")
                page.reload()
                reloaded, submitted, hang_since = True, False, None
        elif not submitted and page.locator(NAME_INPUT).first.count():
            page.locator(NAME_INPUT).first.fill(name, timeout=5000)
            since = fakemic.mark_now(page)
            page.locator(JOIN_BUTTON).first.click(timeout=STEP_TIMEOUT_MS)
            submitted, hang_since = True, None
        if now > deadline:
            raise RuntimeError("zoom: not in the meeting in time")
        time.sleep(1)
