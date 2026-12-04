"""Telemost guest: join flow and URL helpers (Yandex Telemost, the web client).

The call runs in a same-origin iframe `/private-join/<id>` inside `/j/<id>`; the guest opens the
`/private-join/<id>` page directly, so the page it drives is the call itself. That page auto-enables the camera
and the microphone on prejoin: the guest turns the camera off and only ever offers the fake microphone.
"""

from __future__ import annotations

import re
import time

import fakemic

# unverified (Vexa PR #1735, Sept-Oct 2026); pin at the first live run
CONTINUE_IN_BROWSER = '[data-testid="meeting-continue-in-browser-continue"]'
ONBOARDING_CONFIRM = '[data-testid="telemost-3-onboarding-confirm"]'
ENTER = '[data-testid="enter-conference-button"]'
TOOLBAR = '[data-testid="call-toolbar"]'
LEAVE = '[data-testid="end-call-alt-button"]'
# unverified (guessed labels of the prejoin camera toggle); pin at the first live run
CAMERA_OFF = re.compile(r"turn off camera|выключить камеру|отключить камеру", re.I)

STEP_TIMEOUT_MS = 30_000
OPTIONAL_TIMEOUT_MS = 3_000

_JOIN_PATH = re.compile(r"^(https?://[^/?#]+)/(?:j|private-join)/(\d+)")


def private_join_url(url: str) -> str:
    """`https://telemost.yandex.ru/j/<digits>` -> `https://telemost.yandex.ru/private-join/<digits>` (same host)."""
    match = _JOIN_PATH.match(url.strip())
    if not match:
        raise ValueError(f"not a Telemost meeting link: {url!r}")
    return f"{match.group(1)}/private-join/{match.group(2)}"


def _click_if_present(page, selector: str) -> bool:
    try:
        element = page.locator(selector).first
        if not element.count():
            return False
        element.click(timeout=OPTIONAL_TIMEOUT_MS)
        return True
    except Exception:
        return False


def join(page, name: str, timeout_s: int) -> None:
    """From the opened prejoin page to the call: toolbar shown AND a connected peer connection.

    The toolbar is also rendered in the waiting room (seen live), so it alone is not «admitted»; the host admits by hand."""
    _click_if_present(page, CONTINUE_IN_BROWSER)
    _click_if_present(page, ONBOARDING_CONFIRM)
    box = page.get_by_role("textbox").first
    box.wait_for(state="visible", timeout=STEP_TIMEOUT_MS)
    box.fill(name, timeout=5000)
    try:  # the prejoin turns the camera on by itself
        camera = page.get_by_role("button", name=CAMERA_OFF).first
        if camera.count():
            camera.click(timeout=OPTIONAL_TIMEOUT_MS)
    except Exception:
        pass
    since = fakemic.mark_now(page)  # only a peer connection created after this click counts as media
    page.locator(ENTER).first.click(timeout=STEP_TIMEOUT_MS)
    deadline = time.monotonic() + timeout_s
    toolbar = page.locator(TOOLBAR).first
    said = False
    while True:
        shown = bool(toolbar.count())
        reports = fakemic.peer_reports(page, since) if shown else []
        if fakemic.admitted_with_media(shown, fakemic.connected_frames(reports)):
            return
        if shown and not said:
            said = True
            print(f"guest {name}: toolbar shown, waiting for media: {fakemic.describe_peers(reports)}", flush=True)
        if time.monotonic() > deadline:
            raise RuntimeError(
                "telemost: not in the call in time"
                + (
                    " (the toolbar is shown but no media is connected: still in the waiting room? "
                    f"{fakemic.describe_peers(reports)})"
                    if shown
                    else ""
                )
            )
        _click_if_present(page, ONBOARDING_CONFIRM)  # the tour can pop up after entering too
        time.sleep(1)
