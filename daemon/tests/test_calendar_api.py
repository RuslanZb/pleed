"""Calendar routes, CLI and doctor; the secret address never shows up anywhere but the keychain."""

from __future__ import annotations

import json
import logging
import subprocess
import sys

import httpx
import pytest
from calfeeds import FEED_URL, HINT, NOW, SECRET_TOKEN, FeedServer, feed
from conftest import BASE, ConfigProvider
from starlette.testclient import TestClient
from typer.testing import CliRunner

from pleed import calendar, config, doctor, paths, secrets
from pleed import cli as cli_module
from pleed.calendar import cache, feeds
from pleed.cli import app as cli_app
from pleed.server.app import create_app
from pleed.store import SessionStore


@pytest.fixture
def server() -> FeedServer:
    s = FeedServer()
    s.serve(feed("google_style.ics"))
    return s


@pytest.fixture
def api(tmp_path, pairing, server) -> TestClient:
    app = create_app(
        SessionStore(tmp_path / "sessions"),
        ConfigProvider,
        pairing=pairing,
        chrome_extension_id="",
        calendar_transport=server.transport,
    )
    return TestClient(app, base_url=BASE)


class _FrozenDatetime(calendar.datetime):  # type: ignore[name-defined, misc]
    @classmethod
    def now(cls, tz=None):
        return NOW


@pytest.fixture(autouse=True)
def frozen_now(monkeypatch):
    """Syncs run at NOW, the fixture feed's day, whatever today is."""
    monkeypatch.setattr(calendar, "datetime", _FrozenDatetime)


@pytest.fixture(autouse=True)
def offline_doctor(monkeypatch):
    """doctor must not query the real service manager or a daemon running on this machine."""

    class Manager:
        def status(self):
            return "running"

    monkeypatch.setattr(doctor.service, "get_manager", Manager)
    monkeypatch.setattr(doctor.client, "health", lambda *args, **kwargs: None)
    monkeypatch.setattr(doctor, "_listening", lambda port: False)


@pytest.fixture
def cli_feeds(monkeypatch, server):
    """The CLI builds its own HTTP client: point every client at the scripted server."""
    real = httpx.Client

    def client(**kwargs):
        kwargs["transport"] = server.transport
        return real(**kwargs)

    monkeypatch.setattr(feeds.httpx, "Client", client)
    return server


def test_add_list_test_delete_over_the_api(api, auth, server):
    r = api.post("/v1/calendars", json={"url": FEED_URL, "label": "Work"}, headers=auth)
    assert r.status_code == 201, r.text
    added = r.json()
    assert added["id"] == "work"
    assert added["self_emails"] == ["owner@example.com"]  # from X-WR-CALNAME
    assert added["url_hint"] == HINT
    assert added["last_sync"]["ok"] is True and added["last_sync"]["event_count"] > 0
    assert secrets.get("calendar:work") == FEED_URL
    assert [c.id for c in config.load().calendars] == ["work"]

    listed = api.get("/v1/calendars", headers=auth).json()
    assert listed == [added]

    tested = api.post("/v1/calendars/work/test", headers=auth).json()
    assert set(tested) == {"ok", "error", "error_code", "fix", "fix_kind", "at", "event_count", "next"}
    assert tested["ok"] and tested["error"] is None
    for event in tested["next"]:
        assert set(event) == {"title", "start", "end", "has_call_link"}

    assert api.delete("/v1/calendars/work", headers=auth).json() == {"ok": True}
    assert secrets.get("calendar:work") is None
    assert cache.load("work") is None
    assert config.load().calendars == []
    assert api.delete("/v1/calendars/work", headers=auth).status_code == 404
    assert api.post("/v1/calendars/work/test", headers=auth).status_code == 404


def test_a_feed_that_fails_the_check_stores_nothing(api, auth, server):
    server.serve(b"<html>Sign in</html>", headers={"Content-Type": "text/html"})
    r = api.post("/v1/calendars", json={"url": FEED_URL}, headers=auth)
    assert r.status_code == 400
    assert r.json()["error"] == "bad_feed" and "web page" in r.json()["detail"]
    assert r.json()["feed_error"] == "web_page"
    assert config.load().calendars == []
    assert secrets.get("calendar:calendar") is None
    assert api.post("/v1/calendars", json={"label": "x"}, headers=auth).status_code == 400
    assert (
        api.post("/v1/calendars", json={"url": "file:///etc/hosts"}, headers=auth).json()["error"]
        == "bad_feed"
    )


def test_test_reports_the_next_events_with_call_links(api, auth, server):
    api.post("/v1/calendars", json={"url": FEED_URL, "label": "Work"}, headers=auth)
    tested = api.post("/v1/calendars/work/test", headers=auth).json()
    assert tested["next"] == [
        {
            "title": "Design review",
            "start": "2026-12-03T10:00:00Z",
            "end": "2026-12-03T11:00:00Z",
            "has_call_link": True,
        },
        {
            "title": "Lunch with the team",
            "start": "2026-12-03T10:30:00Z",
            "end": "2026-12-03T11:30:00Z",
            "has_call_link": False,
        },
        {
            "title": "1:1 Anna",
            "start": "2026-12-03T14:00:00Z",
            "end": "2026-12-03T14:30:00Z",
            "has_call_link": True,
        },
    ]


def test_url_never_in_toml_logs_or_api(api, auth, server, cli_feeds, caplog, pairing):
    caplog.set_level(logging.DEBUG)
    # Whatever an earlier test set: httpx logs every request at INFO unless the fetcher silences it.
    caplog.set_level(logging.DEBUG, logger="httpx")
    caplog.set_level(logging.DEBUG, logger="httpcore")
    seen: list[str] = []

    # API: add, list, settings, test (good, then failing with the address in the library's message).
    seen.append(api.post("/v1/calendars", json={"url": FEED_URL, "label": "Work"}, headers=auth).text)
    seen.append(api.get("/v1/calendars", headers=auth).text)
    seen.append(api.get("/v1/settings", headers=auth).text)
    seen.append(api.post("/v1/calendars/work/test", headers=auth).text)
    server.fail(httpx.ConnectError(f"cannot connect to {FEED_URL}"))
    failed = api.post("/v1/calendars/work/test", headers=auth)
    assert failed.json()["ok"] is False
    seen.append(failed.text)
    server.fail(httpx.InvalidURL(f"bad url {FEED_URL.replace('%40', '@')}"))
    seen.append(api.post("/v1/calendars/work/test", headers=auth).text)
    seen.append(api.post("/v1/calendars", json={"url": FEED_URL, "label": "Again"}, headers=auth).text)
    page = api.get("/v1/settings", headers=auth).json()["settings"]
    page["calendars"][0]["url"] = FEED_URL
    refused = api.put("/v1/settings", json=page, headers=auth)
    assert refused.status_code == 400
    seen.append(refused.text)
    seen.append(api.get("/v1/settings", headers=auth).text)

    # CLI: add (the address goes in at the hidden prompt), list, test, doctor.
    server.serve(feed("google_style.ics"))
    runner = CliRunner()
    added = runner.invoke(cli_app, ["calendar", "add", "--label", "Home"], input=FEED_URL + "\n")
    assert added.exit_code == 0, added.output
    assert HINT in added.output
    seen.append(added.output)
    for args in (["calendar", "list"], ["calendar", "list", "--json"], ["calendar", "test", "home"]):
        result = runner.invoke(cli_app, args)
        assert result.exit_code == 0, result.output
        seen.append(result.output)
    server.serve(b"Gone", status=410)
    seen.append(runner.invoke(cli_app, ["calendar", "test", "home"]).output)
    seen.append(runner.invoke(cli_app, ["doctor"]).output)
    seen.append(json.dumps([c.to_dict() for c in doctor.run()]))

    # Files: the settings, every cache file; and every log line (httpx's request log included).
    seen.append(config.path().read_text(encoding="utf-8"))
    for path in cache.cache_dir().iterdir():
        seen.append(path.read_text(encoding="utf-8", errors="replace"))
    seen.append(caplog.text)
    seen.extend(r.getMessage() for r in caplog.records)

    assert len(server.requests) >= 6  # the feed really was fetched through all of this
    blob = "\n".join(seen)
    for form in (FEED_URL, SECRET_TOKEN, FEED_URL.replace("%40", "@"), "/calendar/ical/"):
        assert form not in blob, form
    assert HINT in blob
    # The address is only in the keychain.
    assert secrets.get("calendar:work") == FEED_URL
    assert not any(
        FEED_URL in p.read_text(errors="replace") for p in paths.config_dir().rglob("*") if p.is_file()
    )


def test_cli_add_list_update_remove(cli_feeds):
    runner = CliRunner()
    r = runner.invoke(
        cli_app,
        ["calendar", "add", "--label", "Work", "--email", "Me@Example.com", "--email", "alt@example.com"],
        input=FEED_URL + "\n",
    )
    assert r.exit_code == 0, r.output
    (cal,) = config.load().calendars
    assert (cal.id, cal.label, cal.self_emails) == ("work", "Work", ["me@example.com", "alt@example.com"])

    # A re-copied secret link for the same calendar: same id, label and addresses kept.
    new_url = FEED_URL.replace(SECRET_TOKEN, "private-ffff")
    r = runner.invoke(cli_app, ["calendar", "add", "--id", "work"], input=new_url + "\n")
    assert r.exit_code == 0, r.output
    assert "Updated" in r.output
    (cal,) = config.load().calendars
    assert (cal.id, cal.label, cal.self_emails) == ("work", "Work", ["me@example.com", "alt@example.com"])
    assert secrets.get("calendar:work") == new_url
    assert runner.invoke(cli_app, ["calendar", "add", "--id", "nope"], input=new_url + "\n").exit_code == 1

    # A second calendar with the same label gets its own id.
    r = runner.invoke(cli_app, ["calendar", "add", "--label", "Work"], input=FEED_URL + "\n")
    assert [c.id for c in config.load().calendars] == ["work", "work-2"]

    listed = runner.invoke(cli_app, ["calendar", "list"]).output
    assert "work-2" in listed and HINT in listed and "synced" in listed

    tested = runner.invoke(cli_app, ["calendar", "test", "work"])
    assert tested.exit_code == 0 and "Design review" in tested.output and "[call link]" in tested.output

    cli_feeds.serve(b"<html>expired</html>", headers={"Content-Type": "text/html"})
    bad = runner.invoke(cli_app, ["calendar", "add"], input=FEED_URL + "\n")
    assert bad.exit_code == 1 and "Nothing was stored" in bad.output
    assert len(config.load().calendars) == 2

    r = runner.invoke(cli_app, ["calendar", "remove", "work-2", "--yes"])
    assert r.exit_code == 0 and [c.id for c in config.load().calendars] == ["work"]
    assert secrets.get("calendar:work-2") is None
    assert runner.invoke(cli_app, ["calendar", "test", "nope"]).exit_code == 1


def test_doctor_reports_broken_calendar_with_fix(server):
    check = {c.id: c for c in doctor.run()}["calendars"]
    assert check.ok and "no calendars" in check.message

    calendar.add(config.load, config.save, FEED_URL, label="Work", transport=server.transport, now=NOW)
    calendar.add(config.load, config.save, FEED_URL, label="Home", transport=server.transport, now=NOW)
    settings = config.load()
    check = {c.id: c for c in doctor.run()}["calendars"]
    assert check.ok and "2 calendar(s)" in check.message

    server.serve(b"<!DOCTYPE html><html>Sign in</html>", headers={"Content-Type": "text/html"})
    calendar.sync(calendar.find(settings, "work"), transport=server.transport)
    check = {c.id: c for c in doctor.run()}["calendars"]
    assert not check.ok
    assert "'Work' (work)" in check.message and "web page" in check.message
    assert "last good copy" in check.message
    assert "Home" not in check.message
    assert "secret iCal address of 'Work' again" in check.fix
    assert "`pleed calendar add --id work`" in check.fix and "`pleed calendar test work`" in check.fix

    secrets.delete(calendar.secret_name("home"))
    check = {c.id: c for c in doctor.run()}["calendars"]
    assert "'Home' (home): no secret link" in check.message and "--id home" in check.fix

    result = CliRunner().invoke(cli_app, ["doctor"])
    assert "[FAIL] calendars:" in result.output and "pleed calendar test work" in result.output


def test_settings_save_edits_calendars_but_never_adds_or_drops_them(api, auth):
    api.post("/v1/calendars", json={"url": FEED_URL, "label": "Work"}, headers=auth)
    page = api.get("/v1/settings", headers=auth).json()["settings"]

    # A page loaded before the calendar was added saves without it: the calendar stays.
    stale = {**page, "calendars": []}
    assert api.put("/v1/settings", json=stale, headers=auth).status_code == 200
    without_key = {k: v for k, v in page.items() if k != "calendars"}
    assert api.put("/v1/settings", json=without_key, headers=auth).status_code == 200
    assert [c.id for c in config.load().calendars] == ["work"]

    # Label, own addresses and enabled can be edited.
    edited = {**page, "calendars": [{**page["calendars"][0], "label": "Job", "enabled": False}]}
    assert api.put("/v1/settings", json=edited, headers=auth).status_code == 200
    (cal,) = config.load().calendars
    assert (cal.label, cal.enabled, cal.self_emails) == ("Job", False, ["owner@example.com"])

    # A calendar without a keychain entry cannot be made up here.
    made_up = {**page, "calendars": [*page["calendars"], {"id": "other", "label": "Other"}]}
    r = api.put("/v1/settings", json=made_up, headers=auth)
    assert r.status_code == 400 and r.json()["error"] == "calendars_managed"


def test_uninstall_removes_the_calendar_links_from_the_keychain(server, monkeypatch):
    class Manager:
        def uninstall(self):
            pass

    monkeypatch.setattr(cli_module.service, "get_manager", Manager)
    calendar.add(config.load, config.save, FEED_URL, label="Work", transport=server.transport, now=NOW)
    assert CliRunner().invoke(cli_app, ["uninstall", "--yes"]).exit_code == 0
    assert secrets.get("calendar:work") is None
    assert not cache.cache_dir().exists()


def test_settings_put_with_a_url_is_refused_and_nothing_saved(api, auth):
    api.post("/v1/calendars", json={"url": FEED_URL, "label": "Work"}, headers=auth)
    before = config.path().read_text()
    page = api.get("/v1/settings", headers=auth).json()["settings"]
    for extra in ({"url": FEED_URL}, {"link": FEED_URL}):
        body = {**page, "calendars": [{**page["calendars"][0], **extra}]}
        r = api.put("/v1/settings", json=body, headers=auth)
        assert r.status_code == 400, r.text
        assert r.json()["error"] == "calendar_field_read_only"
        assert "pleed calendar add" in r.json()["detail"]
        assert SECRET_TOKEN not in r.text
        assert config.path().read_text() == before
    # The id cannot be renamed through a settings save either (it names the keychain entry).
    renamed = {**page, "calendars": [{**page["calendars"][0], "id": "job"}]}
    assert api.put("/v1/settings", json=renamed, headers=auth).status_code == 400
    assert config.path().read_text() == before


def test_a_url_written_into_the_toml_is_refused_without_echoing_it():
    config.path().parent.mkdir(parents=True, exist_ok=True)
    config.path().write_text(f'[[calendars]]\nid = "work"\nlabel = "Work"\nurl = "{FEED_URL}"\n')
    with pytest.raises(ValueError) as caught:
        config.load()
    message = str(caught.value)
    assert "pleed calendar add" in message and "keychain" in message
    assert SECRET_TOKEN not in message and "calendar.google.com" not in message
    result = CliRunner().invoke(cli_app, ["calendar", "list"])
    assert result.exit_code == 1
    assert "pleed calendar add" in result.output and SECRET_TOKEN not in result.output
    doctor_out = CliRunner().invoke(cli_app, ["doctor"]).output
    assert "pleed calendar add" in doctor_out and SECRET_TOKEN not in doctor_out


def test_the_api_says_how_to_fix_a_broken_calendar(api, auth, server):
    added = api.post("/v1/calendars", json={"url": FEED_URL, "label": "Work"}, headers=auth).json()
    assert added["last_sync"]["error_code"] is None and added["last_sync"]["fix"] is None

    server.serve(b"<html>Sign in</html>", headers={"Content-Type": "text/html"})
    tested = api.post("/v1/calendars/work/test", headers=auth).json()
    assert tested["ok"] is False and tested["error_code"] == "web_page"
    assert "`pleed calendar add --id work`" in tested["fix"]
    assert tested["fix_kind"] == "relink"
    (listed,) = api.get("/v1/calendars", headers=auth).json()
    assert listed["last_sync"]["error_code"] == "web_page"
    assert listed["last_sync"]["fix"] == tested["fix"]
    # The same text doctor shows.
    assert tested["fix"] in {c.id: c for c in doctor.run()}["calendars"].fix

    server.fail(httpx.ReadTimeout("slow"))
    slow = api.post("/v1/calendars/work/test", headers=auth).json()
    assert slow["error_code"] == "timeout" and "network" in slow["fix"]
    assert slow["fix_kind"] == "network"


def test_add_keeps_a_settings_change_made_during_its_fetch(api, auth, server):
    def respond(request):
        # Someone saves the settings while the feed is being fetched.
        changed = config.load()
        changed.general.own_name = "Changed meanwhile"
        config.save(changed)
        return httpx.Response(
            200, content=feed("google_style.ics"), headers={"Content-Type": "text/calendar"}
        )

    server.respond = respond
    assert api.post("/v1/calendars", json={"url": FEED_URL, "label": "Work"}, headers=auth).status_code == 201
    settings = config.load()
    assert settings.general.own_name == "Changed meanwhile"
    assert [c.id for c in settings.calendars] == ["work"]


def test_add_cleans_the_keychain_when_saving_fails(server):
    def broken_save(settings):
        raise OSError("disk full")

    with pytest.raises(OSError):
        calendar.add(config.load, broken_save, FEED_URL, label="Work", transport=server.transport, now=NOW)
    assert secrets.get("calendar:work") is None
    assert cache.load("work") is None


def test_calendar_commands_live_in_their_own_module():
    from pleed.cli_calendar import calendar_app

    assert {c.name for c in calendar_app.registered_commands} == {"add", "list", "test", "remove"}
    # Importable on its own, in a fresh interpreter (no import cycle with cli.py).
    subprocess.run([sys.executable, "-c", "import pleed.cli_calendar"], check=True)


def test_a_settings_save_racing_a_calendar_add_keeps_both(tmp_path, pairing, server, auth):
    """The page's Save (PUT) and Connect (add) share one settings write lock: the add, landing while
    the save is between its load and its save, waits, and neither change is lost."""
    import threading

    armed = threading.Event()
    adder: dict[str, object] = {}

    def add_now() -> None:
        adder["cal"] = calendar.add(
            config.load, config.save, FEED_URL, label="Work", transport=server.transport, now=NOW
        )

    class RacingProvider:
        save = staticmethod(config.save)

        @staticmethod
        def load():
            current = config.load()
            if armed.is_set():  # the save's load: a Connect lands right now
                armed.clear()
                thread = threading.Thread(target=add_now)
                adder["thread"] = thread
                thread.start()
                thread.join(0.5)  # without the shared lock the add completes here
            return current

    app = create_app(
        SessionStore(tmp_path / "sessions"),
        RacingProvider,
        pairing=pairing,
        chrome_extension_id="",
        calendar_transport=server.transport,
    )
    client = TestClient(app, base_url=BASE)
    page = client.get("/v1/settings", headers=auth).json()["settings"]
    page["general"]["own_name"] = "Saved by the page"
    armed.set()
    assert client.put("/v1/settings", json=page, headers=auth).status_code == 200
    adder["thread"].join(5)
    settings = config.load()
    assert settings.general.own_name == "Saved by the page"
    assert [c.id for c in settings.calendars] == ["work"]
    assert secrets.get("calendar:work") == FEED_URL


def test_add_refuses_a_bad_id_or_an_overlong_label_before_fetching(api, auth, server):
    for body in (
        {"url": FEED_URL, "id": "Not An Id"},
        {"url": FEED_URL, "label": "x" * 201},
    ):
        r = api.post("/v1/calendars", json=body, headers=auth)
        assert r.status_code == 400 and r.json()["error"] == "bad_request", r.text
    assert server.requests == []  # nothing downloaded
    assert config.load().calendars == []
    api.post("/v1/calendars", json={"url": FEED_URL, "label": "Work"}, headers=auth)
    page = api.get("/v1/settings", headers=auth).json()["settings"]
    page["calendars"][0]["label"] = "y" * 201
    r = api.put("/v1/settings", json=page, headers=auth)
    assert r.status_code == 400 and r.json()["error"] == "bad_request"
