"""Helpers for calendar tests: synthetic feeds and a scripted feed server (no network)."""

from __future__ import annotations

from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path

import httpx

FIXTURES = Path(__file__).parent / "fixtures" / "calendar"
# Shaped like Google's secret address; the token part is what must never leak.
SECRET_TOKEN = "private-0123456789abcdef0123456789abcdef"
FEED_URL = f"https://calendar.google.com/calendar/ical/owner%40example.com/{SECRET_TOKEN}/basic.ics"
HINT = "https://calendar.google.com/…"
# 2026-12-03 09:00 UTC: the google_style fixture's day.
NOW = datetime(2026, 12, 3, 9, 0, tzinfo=UTC)


def feed(name: str) -> bytes:
    return (FIXTURES / name).read_bytes()


def ms(year: int, month: int, day: int, hour: int, minute: int = 0) -> int:
    return int(datetime(year, month, day, hour, minute, tzinfo=UTC).timestamp() * 1000)


class FeedServer:
    """An ``httpx`` transport whose answer is whatever ``respond`` is set to; records every request."""

    def __init__(self, body: bytes = b"", content_type: str = "text/calendar; charset=UTF-8") -> None:
        self.requests: list[httpx.Request] = []
        self.respond: Callable[[httpx.Request], httpx.Response] = lambda request: httpx.Response(
            200, content=body, headers={"Content-Type": content_type}
        )
        self.transport = httpx.MockTransport(self._handle)

    def _handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        return self.respond(request)

    def serve(self, body: bytes, *, status: int = 200, headers: dict[str, str] | None = None) -> None:
        all_headers = {"Content-Type": "text/calendar; charset=UTF-8", **(headers or {})}
        self.respond = lambda request: httpx.Response(status, content=body, headers=all_headers)

    def fail(self, exc: Exception) -> None:
        def raise_(request: httpx.Request) -> httpx.Response:
            raise exc

        self.respond = raise_
