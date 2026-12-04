"""A demo daemon for screenshots and UI work: the real settings page and API on a temp home, filled with
made-up sessions, calendars and engines. Nothing touches the real keychain, config or network.

    uv run --project daemon python scripts/demo_daemon.py [--port 47899] [--empty]

Prints one JSON line ``{"url": "http://127.0.0.1:<port>/ui/#token=..."}`` when it is ready, then serves
until stopped. ``--empty`` starts with no sessions and no calendars (empty states).
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

HOME = Path(tempfile.mkdtemp(prefix="pleed-demo-"))
os.environ["PLEED_HOME"] = str(HOME)  # before anything reads a path

import httpx  # noqa: E402
import keyring  # noqa: E402
import uvicorn  # noqa: E402
from keyring.backend import KeyringBackend  # noqa: E402

from pleed import calendar, config  # noqa: E402
from pleed.engines import catalog  # noqa: E402
from pleed.server.app import create_app  # noqa: E402
from pleed.server.auth import PairingManager  # noqa: E402
from pleed.store import SessionStore  # noqa: E402


class MemoryKeyring(KeyringBackend):
    priority = 1  # type: ignore[assignment]

    def __init__(self) -> None:
        super().__init__()
        self.data: dict[tuple[str, str], str] = {}

    def get_password(self, service: str, username: str) -> str | None:
        return self.data.get((service, username))

    def set_password(self, service: str, username: str, password: str) -> None:
        self.data[(service, username)] = password

    def delete_password(self, service: str, username: str) -> None:
        self.data.pop((service, username), None)


def catalog_rows(engine: str, cached: set[str]) -> list[dict]:
    return [
        {"value": m.value, "label": m.label, "size_mb": m.size_mb, "cached": m.value in cached}
        for m in catalog.MODELS[engine]
    ]


ENGINES = [
    {
        "name": "mlx-whisper",
        "kind": "local",
        "languages": "*",
        "platforms": ["darwin-arm64"],
        "needs_key": None,
        "provider": None,
        "available": True,
        "reason": "",
        "model_cached": True,
        "key_set": None,
        "in_chain": True,
        "auto": True,
        "install_command": None,
        "default_model": "mlx-community/whisper-large-v3-turbo",
        "models": catalog_rows("mlx-whisper", cached={"mlx-community/whisper-large-v3-turbo"}),
    },
    {
        "name": "faster-whisper",
        "kind": "local",
        "languages": "*",
        "platforms": ["any"],
        "needs_key": None,
        "provider": None,
        "available": False,
        "reason": "faster-whisper is not installed",
        "model_cached": False,
        "key_set": None,
        "in_chain": False,
        "auto": False,
        "install_command": "uv tool install --force 'pleed[faster]'",
        "default_model": "large-v3-turbo",
        "models": catalog_rows("faster-whisper", cached=set()),
    },
    {
        "name": "openai",
        "kind": "cloud",
        "languages": "*",
        "platforms": ["any"],
        "needs_key": "openai",
        "provider": "OpenAI",
        "available": False,
        "reason": "no API key: run pleed engines key openai",
        "model_cached": None,
        "key_set": False,
        "in_chain": True,
        "auto": False,
        "install_command": None,
        "default_model": "gpt-4o-transcribe",
        "models": [],
    },
]

DOCTOR = {
    "en": [
        ("daemon_reachable", True, False, "daemon answers on 127.0.0.1:47811", ""),
        ("service_installed", True, False, "background service is installed and running", ""),
        ("config_valid", True, False, "settings are valid", ""),
        ("engine_available", True, False, "engine mlx-whisper is usable", ""),
        ("model_cached", True, False, "the mlx-whisper model is downloaded", ""),
        ("disk_space", True, False, "182 GB free where recordings are stored", ""),
        ("paired_browsers", True, False, "2 browser(s) paired", ""),
        (
            "last_session",
            False,
            False,
            "last session meet-20261204T151200-q7rd is failed: no speech found",
            "run `pleed retry meet-20261204T151200-q7rd`",
        ),
        (
            "calendars",
            True,
            True,
            "calendar 'Personal' (personal): the server answered HTTP 404",
            "copy the secret iCal address of 'Personal' again, "
            "store it with `pleed calendar add --id personal`",
        ),
    ],
    "ru": [
        ("daemon_reachable", True, False, "фоновая программа отвечает на 127.0.0.1:47811", ""),
        ("service_installed", True, False, "фоновая служба установлена и работает", ""),
        ("config_valid", True, False, "настройки в порядке", ""),
        ("engine_available", True, False, "движок mlx-whisper работает", ""),
        ("model_cached", True, False, "модель mlx-whisper скачана", ""),
        ("disk_space", True, False, "свободно 182 ГБ там, где хранятся записи", ""),
        ("paired_browsers", True, False, "подключено браузеров: 2", ""),
        (
            "last_session",
            False,
            False,
            "последняя сессия meet-20261204T151200-q7rd: ошибка, речь не найдена",
            "выполните `pleed retry meet-20261204T151200-q7rd`",
        ),
        (
            "calendars",
            True,
            True,
            "календарь 'Personal' (personal): сервер ответил HTTP 404",
            "скопируйте секретный адрес 'Personal' заново: `pleed calendar add --id personal`",
        ),
    ],
}


def ics(now: datetime) -> bytes:
    def stamp(d: datetime) -> str:
        return d.strftime("%Y%m%dT%H%M%SZ")

    base = now.replace(minute=0, second=0, microsecond=0)
    events = [
        ("Design review", base + timedelta(hours=2), "https://meet.google.com/abc-defg-hij"),
        ("Weekly sync", base + timedelta(days=1, hours=1), "https://meet.google.com/kqr-fghm-xyz"),
        ("Lunch with Ann", base + timedelta(days=1, hours=4), ""),
        ("Roadmap planning", base + timedelta(days=2), "https://meet.google.com/pln-roadmap-q1"),
    ]
    lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//pleed demo//EN", "X-WR-CALNAME:Work"]
    for i, (title, start, link) in enumerate(events):
        lines += [
            "BEGIN:VEVENT", f"UID:demo-{i}@example.com", f"DTSTAMP:{stamp(now)}", f"DTSTART:{stamp(start)}",
            f"DTEND:{stamp(start + timedelta(minutes=45))}", f"SUMMARY:{title}",
        ]  # fmt: skip
        if link:
            lines.append(f"LOCATION:{link}")
        lines.append("END:VEVENT")
    lines.append("END:VCALENDAR")
    return ("\r\n".join(lines) + "\r\n").encode()


def fill_sessions(store: SessionStore, out_dir: Path, now_ms: int) -> None:
    calls = [
        # id, title, minutes ago, duration min, state, speakers attribution, coverage, error, flags
        ("meet-20261204T163000-a2b3", "Design review", 20, 0, "recording", None, None, None, {}),
        ("meet-20261204T150500-c4d5", "Weekly sync", 95, 52, "processing", None, None, None, {}),
        ("meet-20261204T133000-e6f7", "Roadmap planning: Q1", 190, 64, "done", (2, 3, 0), 0.97, None, {}),
        ("meet-20261204T151200-q7rd", "Interview: backend role", 260, 31, "failed", None, None,
         "no speech found in any track", {}),
        ("meet-20261203T110000-g2h3", "Customer call — Acme", 1650, 38, "done", (1, 2, 1), 0.81, None,
         {"lost_audio": True}),
        ("meet-20261202T090000-j4k5", "Standup", 3100, 14, "done", (1, 0, 3), 0.42, None, {}),
    ]  # fmt: skip
    for sid, title, ago, minutes, state, attribution, coverage, error, flags in calls:
        start = now_ms - ago * 60_000
        events = [
            {
                "type": "session_start", "protocol": 1, "session": sid, "platform": "meet",
                "meeting_code": "abc-defg-hij", "title": title, "url": "https://meet.google.com/abc-defg-hij",
                "started_at": start, "ext_version": "0.1.0", "browser": "chrome/131",
            }
        ]  # fmt: skip
        if state != "recording":
            events.append({"type": "session_end", "t": start + minutes * 60_000, "reason": "left"})
        store.append_events(sid, events, now_ms=now_ms)
        if state == "recording":
            continue
        meta: dict = {"error": error, **flags}
        if state == "done":
            files = []
            for ext in ("md", "json"):
                path = out_dir / f"{sid[5:13]} {title.replace(':', '')}.{ext}"
                path.write_text("demo", encoding="utf-8")
                files.append(str(path))
            meta.update(outputs=files, done_at=now_ms)
            stream, signal, unresolved = attribution
            speakers = (
                [{"id": f"s{i}", "attribution": "stream"} for i in range(stream)]
                + [{"id": f"g{i}", "attribution": "signal"} for i in range(signal)]
                + [{"id": f"u{i}", "attribution": "unresolved"} for i in range(unresolved)]
            )
            (store.session_dir(sid) / "transcript.json").write_text(
                json.dumps({"speakers": speakers, "coverage": coverage}), encoding="utf-8"
            )
        store.set_state(sid, state, **meta)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=47899)
    parser.add_argument("--empty", action="store_true")
    args = parser.parse_args()

    keyring.set_keyring(MemoryKeyring())
    out_dir = HOME / "transcripts"
    out_dir.mkdir(parents=True)

    settings = config.Settings()
    settings.general.own_name = "Alex"
    settings.transcription.engines = ["auto", "openai"]
    settings.platforms["meet"].start = "always"
    settings.platforms["zoom"].enabled = False
    settings.recording.exclude = ["1:1 with HR"]
    settings.aliases = {"Ann K": "Ann Kowalski"}
    settings.outputs = [
        config.OutputSettings(type="markdown", dir="~/pleed/transcripts"),
        config.OutputSettings(type="json", dir="~/pleed/transcripts"),
    ]
    settings.hooks.webhook_url = "https://hooks.example.com/services/T000/B000/secret"
    settings.hooks.webhook_headers = {"Authorization": "keychain:webhook-token"}
    config.save(settings)

    store = SessionStore()
    now = datetime.now(UTC)
    if not args.empty:
        fill_sessions(store, out_dir, int(now.timestamp() * 1000))
        good = httpx.MockTransport(
            lambda r: httpx.Response(200, content=ics(now), headers={"Content-Type": "text/calendar"})
        )
        calendar.add(config.load, config.save, "https://calendar.example.com/ical/work/private-demo/basic.ics",
                     label="Work", self_emails=["alex@example.com"], transport=good)  # fmt: skip
        calendar.add(config.load, config.save, "https://calendar.example.com/ical/home/private-demo/basic.ics",
                     label="Personal", transport=good)  # fmt: skip
        gone = httpx.MockTransport(lambda r: httpx.Response(404))
        calendar.sync(calendar.find(config.load(), "personal"), transport=gone)

    pairing = PairingManager()
    if not args.empty:
        for _ in range(2):
            pairing.redeem(pairing.new_code())

    def tester(name: str) -> dict:
        time.sleep(1.2)
        return {"ok": True, "text": "Привет, это проверка расшифровки.", "seconds": 1.1, "audio_seconds": 6.0}

    # The page shows the settings file path: a neutral one, not this machine's temp folder.
    provider = SimpleNamespace(
        load=config.load, save=config.save, path=lambda: Path("~/.config/pleed/config.toml")
    )
    app = create_app(
        store,
        provider,
        None,
        pairing=pairing,
        engines_provider=lambda: ENGINES,
        engine_tester=tester,
        revealer=lambda path: None,
        doctor_provider=lambda lang: [
            {"id": i, "ok": ok, "warn": warn, "message": m, "fix": f} for i, ok, warn, m, f in DOCTOR[lang]
        ],
        calendar_transport=httpx.MockTransport(
            lambda r: httpx.Response(
                200, content=ics(datetime.now(UTC)), headers={"Content-Type": "text/calendar"}
            )
        ),
    )
    url = f"http://127.0.0.1:{args.port}/ui/#token={pairing.new_ui_token()}"
    print(json.dumps({"url": url, "home": str(HOME)}), flush=True)
    uvicorn.run(app, host="127.0.0.1", port=args.port, log_level="warning", lifespan="off")


if __name__ == "__main__":
    sys.exit(main())
