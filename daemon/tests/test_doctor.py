"""doctor: one check per failure mode, each with a fix; nothing here touches the network, the real
service manager or the keychain."""

from __future__ import annotations

import importlib.metadata
import json
import os
import socket
import subprocess
import sys
import textwrap

import pytest
from typer.testing import CliRunner

from pleed import config, deps, doctor, engines, secrets, service
from pleed.cli import app
from pleed.config import CalendarSettings
from pleed.engines.base import EngineInfo
from pleed.server.auth import PairingManager
from pleed.store import SessionStore

SID = "meet-20261203T101530-k3x7"
NOW = 1_800_000_000_000


def by_id(checks):
    return {c.id: c for c in checks}


class FakeManager:
    def __init__(self, state="running"):
        self.state = state

    def status(self):
        return self.state


@pytest.fixture
def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    settings = config.Settings()
    settings.server.port = port
    config.save(settings)
    return port


@pytest.fixture(autouse=True)
def service_state(monkeypatch):
    manager = FakeManager()
    monkeypatch.setattr(service, "get_manager", lambda: manager)
    return manager


class StubEngine:
    info = EngineInfo(name="stub", kind="local", languages="*", platforms=["any"])
    cached = True

    def __init__(self, options=None):
        pass

    def available(self):
        return True, ""

    def model_cached(self):
        return StubEngine.cached


def use_engines(*names):
    settings = config.load()
    settings.transcription.engines = list(names)
    config.save(settings)


def test_check_ids_and_order(free_port):
    assert [c.id for c in doctor.run()] == [
        "dependencies",
        "daemon_reachable",
        "service_installed",
        "port_owner",
        "config_valid",
        "engine_available",
        "model_cached",
        "disk_space",
        "paired_browsers",
        "extension_build",
        "last_session",
        "calendars",
    ]


def test_doctor_reports_unreachable_with_fix(free_port):
    check = by_id(doctor.run())["daemon_reachable"]
    assert not check.ok
    assert "pleed setup" in check.fix
    assert str(free_port) in check.message


def test_daemon_reachable_when_health_answers(free_port, monkeypatch):
    monkeypatch.setattr("pleed.client.health", lambda *a, **k: {"ok": True, "protocol": 1})
    checks = by_id(doctor.run())
    assert checks["daemon_reachable"].ok
    assert "pleed daemon" in checks["port_owner"].message


def test_daemon_running_an_older_version_is_a_warning(free_port, monkeypatch):
    monkeypatch.setattr("pleed.client.health", lambda *a, **k: {"ok": True, "version": "0.0.1"})
    check = by_id(doctor.run())["daemon_reachable"]
    assert check.ok and check.warn
    assert "0.0.1" in check.message
    assert "pleed setup" in check.fix


@pytest.mark.parametrize(
    ("state", "ok", "fix"),
    [
        ("running", True, ""),
        ("stopped", False, "pleed setup"),
        ("not_installed", False, "pleed setup"),
    ],
)
def test_service_installed(free_port, service_state, state, ok, fix):
    service_state.state = state
    check = by_id(doctor.run())["service_installed"]
    assert check.ok is ok
    assert fix in check.fix


def test_service_check_on_an_unsupported_os_does_not_fail(free_port, monkeypatch):
    def unsupported():
        raise NotImplementedError("planned: step 6")

    monkeypatch.setattr(service, "get_manager", unsupported)
    assert by_id(doctor.run())["service_installed"].ok


def test_port_owner_is_free(free_port):
    check = by_id(doctor.run())["port_owner"]
    assert check.ok
    assert "free" in check.message


def test_port_owner_names_a_foreign_listener(free_port, monkeypatch):
    def lsof(argv, **kwargs):
        assert argv[0] == "lsof"
        return subprocess.CompletedProcess(argv, 0, "p777\ncsomething-else\n", "")

    monkeypatch.setattr(doctor.subprocess, "run", lsof)
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", free_port))
        listener.listen()
        check = by_id(doctor.run())["port_owner"]
    assert not check.ok
    assert "something-else, pid 777" in check.message
    assert "[server] port" in check.fix


def test_config_valid_and_missing_file_is_not_created(free_port):
    config.path().unlink()
    check = by_id(doctor.run())["config_valid"]
    assert check.ok
    assert not config.path().exists()


def test_config_invalid_fails_with_message_and_fix(free_port):
    config.path().write_text('[[outputs]]\ntype = "markdown"\ndir = "relative/out"\n', encoding="utf-8")
    checks = by_id(doctor.run())
    assert not checks["config_valid"].ok
    assert "absolute path" in checks["config_valid"].message
    assert str(config.path()) in checks["config_valid"].fix
    assert not checks["engine_available"].ok  # cannot be judged on a broken config
    assert "config_valid" in checks["engine_available"].fix


def test_config_unparsable_toml_fails(free_port):
    config.path().write_text("not [valid toml", encoding="utf-8")
    assert not by_id(doctor.run())["config_valid"].ok


def test_engine_available_needs_the_cloud_key(free_port):
    use_engines("openai")
    check = by_id(doctor.run())["engine_available"]
    assert not check.ok
    assert "openai" in check.message
    assert check.fix
    secrets.set("openai", "sk-test")
    assert by_id(doctor.run())["engine_available"].ok


def test_engine_available_unknown_engine(free_port):
    use_engines("no-such-engine")
    check = by_id(doctor.run())["engine_available"]
    assert not check.ok
    assert "no-such-engine" in check.message


def test_model_cached_reports_a_missing_download(free_port, monkeypatch):
    monkeypatch.setitem(engines.registry, "stub", StubEngine)
    use_engines("stub")
    StubEngine.cached = False
    check = by_id(doctor.run())["model_cached"]
    assert not check.ok
    assert "pleed setup" in check.fix
    StubEngine.cached = True
    assert by_id(doctor.run())["model_cached"].ok


def test_model_cached_ok_for_engine_without_a_model(free_port):
    use_engines("fake")
    assert by_id(doctor.run())["model_cached"].ok


@pytest.mark.parametrize(("free_bytes", "warn"), [(1 * 1024**3, True), (5 * 1024**3, False)])
def test_disk_space_warns_under_2_gb_without_failing(free_port, monkeypatch, free_bytes, warn):
    usage = type("U", (), {"free": free_bytes, "total": 10**12, "used": 0})
    monkeypatch.setattr(doctor.shutil, "disk_usage", lambda p: usage)
    check = by_id(doctor.run())["disk_space"]
    assert check.ok
    assert check.warn is warn
    assert (not warn) or check.fix


def test_paired_browsers(free_port):
    assert not by_id(doctor.run())["paired_browsers"].ok
    assert "pleed pair" in by_id(doctor.run())["paired_browsers"].fix
    manager = PairingManager()
    assert manager.redeem(manager.new_code())
    check = by_id(doctor.run())["paired_browsers"]
    assert check.ok
    assert "1 browser" in check.message


def _paired_browser_reporting(build, browser="chrome/120"):
    from pleed import extension_builds

    manager = PairingManager()
    token = manager.redeem(manager.new_code())
    extension_builds.BuildLog().record(extension_builds.token_key(token), build, browser, NOW)
    return token


def test_extension_build_unknown_until_a_browser_reports_one(free_port, monkeypatch):
    from pleed import extension_builds

    monkeypatch.setattr(extension_builds, "bundled", lambda bundle=None: {"chrome": "chrome-aaaaaaaaaaaa"})
    check = by_id(doctor.run())["extension_build"]
    assert check.ok and not check.warn
    manager = PairingManager()
    assert manager.redeem(manager.new_code())  # an older extension: paired, never reported a build
    check = by_id(doctor.run())["extension_build"]
    assert check.ok and not check.warn


def test_extension_build_current_is_ok(free_port, monkeypatch):
    from pleed import extension_builds

    monkeypatch.setattr(extension_builds, "bundled", lambda bundle=None: {"chrome": "chrome-aaaaaaaaaaaa"})
    _paired_browser_reporting("chrome-aaaaaaaaaaaa")
    check = by_id(doctor.run())["extension_build"]
    assert check.ok and not check.warn


def test_extension_build_older_than_the_bundled_one_warns_with_the_fix(free_port, monkeypatch):
    from pleed import extension_builds

    monkeypatch.setattr(
        extension_builds,
        "bundled",
        lambda bundle=None: {"chrome": "chrome-aaaaaaaaaaaa", "firefox": "firefox-cccccccccccc"},
    )
    _paired_browser_reporting("chrome-aaaaaaaaaaaa", "chrome/120")
    _paired_browser_reporting("firefox-bbbbbbbbbbbb", "firefox/142")
    check = by_id(doctor.run())["extension_build"]
    assert check.ok and check.warn
    assert "firefox/142" in check.message and "chrome/120" not in check.message
    assert "reload the extension" in check.fix.lower() and "call tab" in check.fix.lower()
    ru = by_id(doctor.run("ru"))["extension_build"]
    assert "firefox/142" in ru.message and "перезагрузите расширение" in ru.fix.lower()


def test_extension_build_of_an_unpaired_browser_is_ignored(free_port, monkeypatch):
    from pleed import extension_builds

    monkeypatch.setattr(extension_builds, "bundled", lambda bundle=None: {"chrome": "chrome-aaaaaaaaaaaa"})
    _paired_browser_reporting("chrome-bbbbbbbbbbbb")
    PairingManager().revoke_all()
    check = by_id(doctor.run())["extension_build"]
    assert check.ok and not check.warn


def start_event(sid):
    return {
        "type": "session_start",
        "protocol": 1,
        "session": sid,
        "platform": "meet",
        "meeting_code": "abc-defg-hij",
        "title": "Weekly",
        "url": "https://meet.example.test/x",
        "started_at": NOW - 5000,
        "ext_version": "0.1.0",
        "browser": "chrome/120",
    }


def test_last_session(free_port):
    assert by_id(doctor.run())["last_session"].ok  # none yet
    store = SessionStore()
    store.append_events(SID, [start_event(SID)], now_ms=NOW)
    assert by_id(doctor.run())["last_session"].ok
    store.set_state(SID, "failed", error="engine exploded")
    check = by_id(doctor.run())["last_session"]
    assert not check.ok
    assert "engine exploded" in check.message
    assert f"pleed retry {SID}" in check.fix


def test_every_failing_check_carries_a_fix(free_port, monkeypatch):
    # fresh machine: most checks fail
    fresh = doctor.run()

    # a service manager that cannot be asked, and sessions that cannot be read
    def broken_manager():
        raise RuntimeError("launchctl exploded")

    monkeypatch.setattr(service, "get_manager", broken_manager)

    def unreadable(self, limit):
        raise PermissionError("denied")

    monkeypatch.setattr(SessionStore, "list", unreadable)
    broken = doctor.run()
    config.path().write_text("not [valid toml", encoding="utf-8")
    invalid = doctor.run()
    failing = [c for c in fresh + broken + invalid if not c.ok]
    assert {c.id for c in failing} >= {
        "daemon_reachable",
        "service_installed",
        "config_valid",
        "engine_available",
        "paired_browsers",
        "last_session",
    }
    for check in failing:
        assert check.fix.strip(), f"{check.id} fails without a fix: {check.message}"
    assert (
        "cannot query the service manager" in next(c for c in broken if c.id == "service_installed").message
    )
    assert "cannot read the sessions" in next(c for c in broken if c.id == "last_session").message


def test_doctor_command_exits_1_on_a_failed_check(free_port):
    result = CliRunner().invoke(app, ["doctor"])
    assert result.exit_code == 1
    assert "[FAIL] daemon_reachable" in result.output
    assert "fix:" in result.output


def test_doctor_command_json(free_port):
    result = CliRunner().invoke(app, ["doctor", "--json"])
    payload = json.loads(result.stdout)
    assert [c["id"] for c in payload][:3] == ["dependencies", "daemon_reachable", "service_installed"]
    assert set(payload[0]) == {"id", "ok", "message", "fix", "warn"}


# ---- per-platform engine overrides -----------------------------------------------------------


class MissingEngine(StubEngine):
    info = EngineInfo(name="missing", kind="local", languages="*", platforms=["any"])

    def available(self):
        return False, "not installed"


def set_platform_engines(**by_platform):
    settings = config.load()
    for name, names in by_platform.items():
        settings.platforms[name].engines = names
    config.save(settings)


def test_doctor_checks_the_chain_of_a_platform_with_an_override(free_port, monkeypatch):
    monkeypatch.setitem(engines.registry, "stub", StubEngine)
    monkeypatch.setitem(engines.registry, "missing", MissingEngine)
    use_engines("stub")
    set_platform_engines(zoom=["missing"])
    checks = by_id(doctor.run())
    assert checks["engine_available"].ok and checks["model_cached"].ok  # the global chain, other platforms
    zoom = checks["engine_available:zoom"]
    assert not zoom.ok and "zoom" in zoom.message and "missing: not installed" in zoom.message
    assert "zoom" in checks["model_cached:zoom"].message
    assert [c.id for c in doctor.run() if "engine" in c.id or "model" in c.id] == [
        "engine_available",
        "model_cached",
        "engine_available:zoom",
        "model_cached:zoom",
    ]


def test_an_unknown_engine_in_an_override_fails_that_platform_only(free_port, monkeypatch):
    monkeypatch.setitem(engines.registry, "stub", StubEngine)
    use_engines("stub")
    set_platform_engines(meet=["no-such-engine"])
    checks = by_id(doctor.run())
    assert checks["engine_available"].ok
    assert not checks["engine_available:meet"].ok
    assert "meet" in checks["engine_available:meet"].message
    assert "no-such-engine" in checks["engine_available:meet"].message


def test_a_working_override_is_reported_ok_and_names_the_platform(free_port, monkeypatch):
    monkeypatch.setitem(engines.registry, "stub", StubEngine)
    use_engines("no-such-engine")
    set_platform_engines(**{name: ["stub"] for name in config.PLATFORM_NAMES})
    checks = by_id(doctor.run())
    assert "engine_available" not in checks  # every platform has its own chain: the global one is unused
    assert "model_cached" not in checks
    for name in config.PLATFORM_NAMES:
        assert checks[f"engine_available:{name}"].ok
        assert name in checks[f"engine_available:{name}"].message


# ---- language --------------------------------------------------------------------------------


def test_doctor_texts_have_the_same_keys_and_placeholders():
    import string

    from pleed.doctor_text import TEXT

    def fields(text):
        return {name for _, name, _, _ in string.Formatter().parse(text) if name}

    assert set(TEXT["en"]) == set(TEXT["ru"])
    for key, english in TEXT["en"].items():
        assert fields(english) == fields(TEXT["ru"][key]), key


def test_doctor_speaks_russian_with_the_same_ids(monkeypatch):
    monkeypatch.setattr(doctor.client, "health", lambda *a, **k: None)
    service_failed = FakeManager("not_installed")
    monkeypatch.setattr(service, "get_manager", lambda: service_failed)
    english = doctor.run()
    russian = doctor.run(lang="ru")
    assert [c.id for c in russian] == [c.id for c in english]
    for check in russian:
        assert any("а" <= ch <= "я" for ch in check.message.lower()), check
        if check.fix:
            assert any("а" <= ch <= "я" for ch in check.fix.lower()), check
    assert english == doctor.run(lang="en")


def test_doctor_command_follows_the_interface_language_and_json_stays_english(monkeypatch):
    monkeypatch.setattr(doctor.client, "health", lambda *a, **k: None)
    settings = config.load()
    settings.general.ui_language = "ru"
    config.save(settings)
    text = CliRunner().invoke(app, ["doctor"]).output
    assert "исправить:" in text
    data = json.loads(CliRunner().invoke(app, ["doctor", "--json"]).output)
    assert {c["id"] for c in data} >= {"daemon_reachable", "paired_browsers"}
    assert all(not any("а" <= ch <= "я" for ch in c["message"].lower()) for c in data)


def test_russian_doctor_wraps_a_settings_error_and_names_the_session_state(monkeypatch):
    monkeypatch.setattr(doctor.client, "health", lambda *a, **k: None)
    config.path().parent.mkdir(parents=True, exist_ok=True)
    config.path().write_text("[general]\nlanguage = 5\n")
    checks = {c.id: c for c in doctor.run(lang="ru")}
    assert checks["config_valid"].message.startswith("файл настроек с ошибкой: ")
    english = {c.id: c for c in doctor.run()}["config_valid"].message
    assert checks["config_valid"].message.endswith(english)  # the validator's own text is kept
    config.path().unlink()
    SessionStore().append_events(SID, [start_event(SID)], now_ms=NOW)
    message = {c.id: c for c in doctor.run(lang="ru")}["last_session"].message
    assert "запись идёт" in message and "recording" not in message


# ---- dependencies ----------------------------------------------------------------------------------

REQUIRES = [
    "rich>=13.7",
    "icalendar>=7,<8",
    "faster-whisper>=1.0 ; extra == 'faster'",
    "mlx-whisper>=0.4 ; platform_machine == 'arm64' and sys_platform == 'darwin' and extra == 'mlx'",
]
LINUX = {"sys_platform": "linux", "platform_machine": "x86_64"}
APPLE = {"sys_platform": "darwin", "platform_machine": "arm64"}


def versions(**installed):
    def version(name):
        key = name.lower().replace("-", "_")
        if key in installed:
            return installed[key]
        raise importlib.metadata.PackageNotFoundError(name)

    return version


@pytest.fixture(params=["packaging", "fallback"])
def requirement_reader(request, monkeypatch):
    """Every dependency test runs with ``packaging`` and with the fallback used when it is missing."""
    if request.param == "fallback":
        for name in ("packaging", "packaging.requirements", "packaging.markers", "packaging.specifiers"):
            monkeypatch.setitem(sys.modules, name, None)
    return request.param


def test_dependency_problems_name_missing_and_wrong_versions(requirement_reader):
    found = deps.problems(
        requires=REQUIRES, extras=["openai"], version=versions(rich="13.0"), environment=LINUX
    )
    assert found == [
        deps.Problem("rich", "rich>=13.7", "13.0"),
        deps.Problem("icalendar", "icalendar>=7,<8", None),
    ]
    too_new = deps.problems(requires=REQUIRES, extras=[], version=versions(rich="14", icalendar="8.0.1"))
    assert [(p.name, p.installed) for p in too_new] == [("icalendar", "8.0.1")]


def test_dependency_problems_follow_the_extras_and_the_platform(requirement_reader):
    ok = versions(rich="14.1.0", icalendar="7.0.2")
    assert deps.problems(requires=REQUIRES, extras=[], version=ok, environment=APPLE) == []
    faster = deps.problems(requires=REQUIRES, extras=["faster"], version=ok, environment=LINUX)
    assert [p.name for p in faster] == ["faster-whisper"]
    assert deps.problems(requires=REQUIRES, extras=["mlx"], version=ok, environment=LINUX) == []
    mlx = deps.problems(requires=REQUIRES, extras=["mlx", "openai"], version=ok, environment=APPLE)
    assert [(p.name, p.requirement, p.installed) for p in mlx] == [("mlx-whisper", "mlx-whisper>=0.4", None)]


def test_install_extras_come_from_the_uv_receipt(tmp_path):
    (tmp_path / "uv-receipt.toml").write_text(
        '[tool]\nrequirements = [{ name = "pleed", extras = ["mlx", "openai"], editable = "/src" }]\n'
    )
    assert deps.install_extras(tmp_path) == ["mlx", "openai"]
    assert deps.install_extras(tmp_path / "elsewhere") == []


def test_the_cloud_extras_and_a_git_installed_gigaam_are_never_reported_missing(tmp_path):
    """The cloud engines need only httpx (a base dependency) and GigaAM is no extra of pleed: an
    install with these extras, or with GigaAM added through ``--with``, has nothing to repair."""
    (tmp_path / "uv-receipt.toml").write_text(
        "[tool]\nrequirements = [\n"
        '  { name = "pleed", extras = ["openai", "groq", "deepgram", "elevenlabs"],'
        ' editable = "/src" },\n'
        '  { name = "gigaam", extras = ["torch"], git = "https://example.test/GigaAM?rev=abc" },\n'
        "]\n"
    )
    extras = deps.install_extras(tmp_path)
    assert extras == ["openai", "groq", "deepgram", "elevenlabs"]
    assert deps.problems(extras=extras) == []  # the real metadata of this checkout, every package present
    assert not any(p.name == "gigaam" for p in deps.problems(extras=["gigaam"]))


def test_dependencies_check_is_ok_in_a_complete_install(free_port):
    check = doctor.run()[0]
    assert check.id == "dependencies"
    assert check.ok, check.message


def fake_problems(
    monkeypatch, command="uv tool install --force --editable 'pleed[mlx,openai] @ file:///src'"
):
    found = [deps.Problem("icalendar", "icalendar>=7,<8", None), deps.Problem("rich", "rich>=13.7", "13.0")]
    monkeypatch.setattr(deps, "problems", lambda **kwargs: found)
    monkeypatch.setattr(deps, "repair_command", lambda problems: command)
    return found


def test_dependencies_check_names_what_is_missing_and_the_reinstall_command(free_port, monkeypatch):
    fake_problems(monkeypatch)
    check = by_id(doctor.run())["dependencies"]
    assert not check.ok
    assert "icalendar" in check.message and ">=7,<8" in check.message
    assert "rich 13.0" in check.message
    assert "uv tool install --force --editable 'pleed[mlx,openai] @ file:///src'" in check.fix
    russian = by_id(doctor.run(lang="ru"))["dependencies"]
    assert not russian.ok
    assert any("а" <= ch <= "я" for ch in russian.message.lower())
    assert "uv tool install --force --editable" in russian.fix


def test_dependencies_check_without_a_known_install_still_says_what_to_do(free_port, monkeypatch):
    fake_problems(monkeypatch, command=None)
    check = by_id(doctor.run())["dependencies"]
    assert not check.ok
    assert "reinstall pleed" in check.fix


def test_a_check_that_cannot_import_its_module_fails_with_the_reinstall_fix(free_port, monkeypatch):
    def broken(*args, **kwargs):
        raise ModuleNotFoundError("No module named 'icalendar'", name="icalendar")

    monkeypatch.setattr(doctor, "_calendars", broken)
    monkeypatch.setattr(deps, "repair_command", lambda problems: "REINSTALL-COMMAND")
    checks = by_id(doctor.run())
    assert not checks["calendars"].ok
    assert "icalendar" in checks["calendars"].message
    assert "REINSTALL-COMMAND" in checks["calendars"].fix
    assert "disk_space" in checks  # the other checks still ran


def test_doctor_prints_without_the_calendar_libraries(free_port, pleed_home):
    """The owner's case: a tool venv made before the calendar dependencies existed. Every command used to
    crash on import; doctor must still run and name the problem."""
    script = textwrap.dedent(
        """
        import importlib.metadata, sys
        real = importlib.metadata.version
        def version(name):
            if name.replace("_", "-") in ("icalendar", "recurring-ical-events"):
                raise importlib.metadata.PackageNotFoundError(name)
            return real(name)
        importlib.metadata.version = version
        # metadata written before the calendar dependencies existed: only the checkout's pyproject has them
        real_requires = importlib.metadata.requires
        def requires(name):
            found = real_requires(name)
            if name != "pleed":
                return found
            return [r for r in found if not r.startswith(("icalendar", "recurring-ical-events"))]
        importlib.metadata.requires = requires
        sys.modules["icalendar"] = None
        sys.modules["recurring_ical_events"] = None
        from pleed.cli import app
        app(["doctor", "--json"], prog_name="pleed")
        """
    )
    settings = config.load()
    settings.calendars = [CalendarSettings(id="work", label="Work")]
    config.save(settings)
    env = {**os.environ, "PYTHON_KEYRING_BACKEND": "keyring.backends.null.Keyring"}  # never the real one
    done = subprocess.run(
        [sys.executable, "-c", script], capture_output=True, text=True, check=False, env=env
    )
    assert "Traceback" not in done.stderr, done.stderr
    checks = {c["id"]: c for c in json.loads(done.stdout)}
    assert not checks["dependencies"]["ok"]
    assert "icalendar" in checks["dependencies"]["message"]
    assert "calendars" in checks
