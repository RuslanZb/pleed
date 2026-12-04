"""``pleed doctor``: one check per thing that commonly keeps recordings from becoming
transcripts, each with the command that fixes it."""

from __future__ import annotations

import shutil
import socket
import subprocess
from collections.abc import Callable
from dataclasses import asdict, dataclass

import pleed
from pleed import client, config, deps, engines, extension_builds, paths, secrets, service
from pleed.config import CalendarSettings, Settings
from pleed.doctor_text import DoctorTexts
from pleed.server.auth import PairingManager
from pleed.store import SessionStore

__all__ = ["CHECK_IDS", "LOW_DISK_BYTES", "Check", "port_check", "render", "run"]

LOW_DISK_BYTES = 2 * 1024**3
CHECK_IDS = (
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
)


@dataclass(frozen=True)
class Check:
    id: str
    ok: bool
    message: str
    fix: str = ""
    # A warning is reported but does not fail the run (``ok`` stays True).
    warn: bool = False

    def to_dict(self) -> dict:
        return asdict(self)


def run(lang: str = "en") -> list[Check]:
    """All checks, in :data:`CHECK_IDS` order, worded in ``lang`` (``en`` or ``ru``; the ids never change).

    ``dependencies`` comes first and needs only the standard library; a later check whose code cannot
    import a package fails with the reinstall command instead of stopping the whole run."""
    t = DoctorTexts(lang)
    settings, config_error = _load_settings()
    port = settings.server.port
    health = client.health(port)
    reachable = health is not None
    return [
        _dependencies(t),
        *_guarded(t, ["daemon_reachable"], lambda: _daemon_reachable(t, port, health)),
        *_guarded(t, ["service_installed"], lambda: _service_installed(t)),
        *_guarded(t, ["port_owner"], lambda: _port_owner(t, port, reachable)),
        *_guarded(t, ["config_valid"], lambda: _config_valid(t, config_error)),
        *_guarded(t, ["engine_available", "model_cached"], lambda: _engine_checks(t, settings, config_error)),
        *_guarded(t, ["disk_space"], lambda: _disk_space(t)),
        *_guarded(t, ["paired_browsers"], lambda: _paired_browsers(t)),
        *_guarded(t, ["extension_build"], lambda: _extension_build(t)),
        *_guarded(t, ["last_session"], lambda: _last_session(t)),
        *_guarded(t, ["calendars"], lambda: _calendars(t, settings)),
    ]


def _reinstall_fix(t: DoctorTexts, found: list[deps.Problem] | None = None) -> str:
    try:
        command = deps.repair_command(deps.problems() if found is None else found)
    except Exception:  # the advice must never break the run
        command = None
    return t("deps_fix", command=command) if command else t("deps_fix_generic")


def _dependencies(t: DoctorTexts) -> Check:
    """Every package pleed requires (plus those of the install's extras) is installed in a version it
    accepts: an editable install keeps the packages of the day it was made while its code moves on."""
    try:
        found = deps.problems()
    except Exception:  # odd metadata: nothing exact to say, and the rest of doctor must still run
        found = []
    if not found:
        return Check("dependencies", True, t("deps_ok"))
    parts = [
        t("deps_missing", name=p.name, requirement=p.requirement)
        if p.installed is None
        else t("deps_wrong", name=p.name, installed=p.installed, requirement=p.requirement)
        for p in found
    ]
    return Check("dependencies", False, "; ".join(parts), _reinstall_fix(t, found))


def _guarded(t: DoctorTexts, ids: list[str], compute: Callable[[], Check | list[Check]]) -> list[Check]:
    """The checks ``compute`` makes; when its code cannot import a package, each of ``ids`` fails with the
    reinstall command."""
    try:
        made = compute()
    except ImportError as exc:
        message = t("import_failed", module=exc.name or exc)
        return [Check(check_id, False, message, _reinstall_fix(t)) for check_id in ids]
    return made if isinstance(made, list) else [made]


def render(checks: list[Check], lang: str = "en") -> list[str]:
    """``[ok  ] id: message`` lines, each problem followed by its fix, labelled in ``lang``."""
    t = DoctorTexts(lang)
    lines: list[str] = []
    for c in checks:
        tag = t("tag_ok") if c.ok and not c.warn else t("tag_warn") if c.ok else t("tag_fail")
        lines.append(f"[{tag}] {c.id}: {c.message}")
        if not c.ok or c.warn:
            lines.append(f"{' ' * 7}{t('fix_label')}: {c.fix}")
    return lines


def port_check(port: int, lang: str = "en") -> Check:
    """The ``port_owner`` check on its own (the setup wizard runs it before anything is installed)."""
    return _port_owner(DoctorTexts(lang), port, client.health(port) is not None)


def _load_settings() -> tuple[Settings, str | None]:
    """Settings (defaults when the file is unreadable) and the load error, if any. Unlike
    ``config.load`` this never creates the file."""
    if not config.path().exists():
        return Settings(), None
    try:
        return config.load(), None
    except Exception as exc:
        return Settings(), str(exc)


def _daemon_reachable(t: DoctorTexts, port: int, health: dict | None) -> Check:
    if health is not None:
        running = health.get("version")
        installed = pleed.__version__
        if running and str(running) != installed:  # upgraded, but the service still runs the old code
            return Check(
                "daemon_reachable",
                True,
                t("daemon_old", port=port, running=running, installed=installed),
                t("daemon_old_fix"),
                warn=True,
            )
        return Check("daemon_reachable", True, t("daemon_ok", port=port))
    return Check("daemon_reachable", False, t("daemon_down", port=port), t("daemon_down_fix"))


def _service_installed(t: DoctorTexts) -> Check:
    try:
        state = service.get_manager().status()
    except NotImplementedError:
        return Check("service_installed", True, t("service_unsupported"))
    except Exception as exc:
        return Check("service_installed", False, t("service_query_failed", error=exc), t("service_query_fix"))
    if state == "running":
        return Check("service_installed", True, t("service_running"))
    if state == "stopped":
        log = paths.data_dir() / "daemon.log"
        return Check("service_installed", False, t("service_stopped"), t("service_stopped_fix", log=log))
    return Check("service_installed", False, t("service_missing"), t("service_missing_fix"))


def _port_owner(t: DoctorTexts, port: int, reachable: bool) -> Check:
    if reachable:
        return Check("port_owner", True, t("port_ours", port=port))
    if not _listening(port):
        return Check("port_owner", True, t("port_free", port=port))
    owner = _lsof_owner(port)
    return Check(
        "port_owner",
        False,
        t("port_taken", port=port, owner=f" ({owner})" if owner else ""),
        t("port_taken_fix", path=config.path()),
    )


def _listening(port: int) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=0.5):
            return True
    except OSError:
        return False


def _lsof_owner(port: int) -> str:
    """``command, pid N`` of the listener, best effort (empty when lsof is missing)."""
    try:
        result = subprocess.run(
            ["lsof", "-nP", f"-iTCP:{port}", "-sTCP:LISTEN", "-Fcp"],
            check=False,
            capture_output=True,
            text=True,
            timeout=5,
        )
    except (OSError, subprocess.TimeoutExpired):
        return ""
    fields = {line[0]: line[1:] for line in result.stdout.splitlines() if line}
    if "p" not in fields:
        return ""
    return f"{fields.get('c', 'unknown')}, pid {fields['p']}"


def _config_valid(t: DoctorTexts, error: str | None) -> Check:
    if error is None:
        return Check("config_valid", True, t("config_ok", path=config.path()))
    return Check("config_valid", False, t("config_invalid", error=error), t("config_fix", path=config.path()))


def _engine_checks(t: DoctorTexts, settings: Settings, config_error: str | None) -> list[Check]:
    """``engine_available`` and ``model_cached`` for the global chain (when some platform uses it), then
    the same two, suffixed ``:<platform>``, for every platform whose ``engines`` override replaces it."""
    if config_error is not None:
        blocked, fix = t("engine_blocked"), t("engine_blocked_fix")
        return [Check("engine_available", False, blocked, fix), Check("model_cached", False, blocked, fix)]
    overridden = [name for name, platform in settings.platforms.items() if platform.engines]
    checks: list[Check] = []
    if len(overridden) < len(settings.platforms):  # the global chain still runs for some platform
        checks += _chain_checks(t, settings, None)
    for name in overridden:
        checks += _chain_checks(t, settings, name)
    return checks


def _chain_checks(t: DoctorTexts, settings: Settings, platform: str | None) -> list[Check]:
    """The two engine checks for the chain that runs for ``platform`` (None: the global chain)."""
    suffix = "" if platform is None else f":{platform}"
    prefix = "" if platform is None else t("platform_prefix", platform=platform)
    try:
        chain = engines.resolve_chain(settings, platform)
    except engines.NoEngineAvailable as exc:
        fix = t("engines_list_fix")
        return [
            Check(f"engine_available{suffix}", False, prefix + str(exc), fix),
            Check(f"model_cached{suffix}", False, prefix + t("no_engine_to_check"), fix),
        ]
    usable: list[engines.Engine] = []
    reasons: list[str] = []
    for engine in chain:
        available, reason = engine.available()
        if available:
            usable.append(engine)
        else:
            reasons.append(f"{engine.info.name}: {reason}")
    if not usable:
        fix = t("no_usable_engine_fix")
        return [
            Check(
                f"engine_available{suffix}",
                False,
                prefix + t("no_usable_engine", reasons="; ".join(reasons)),
                fix,
            ),
            Check(f"model_cached{suffix}", False, prefix + t("no_usable_engine_model"), fix),
        ]
    first = usable[0]
    model = _model_check(t, first)
    return [
        Check(f"engine_available{suffix}", True, prefix + t("engine_usable", name=first.info.name)),
        Check(f"model_cached{suffix}", model.ok, prefix + model.message, model.fix),
    ]


def _model_check(t: DoctorTexts, engine: engines.Engine) -> Check:
    name = engine.info.name
    cached: Callable[[], bool] | None = getattr(engine, "model_cached", None)
    if cached is None:
        return Check("model_cached", True, t("model_none", name=name))
    if cached():
        return Check("model_cached", True, t("model_cached", name=name))
    return Check("model_cached", False, t("model_missing", name=name), t("model_missing_fix", name=name))


def _disk_space(t: DoctorTexts) -> Check:
    probe = paths.data_dir()
    while not probe.exists() and probe != probe.parent:
        probe = probe.parent
    free = shutil.disk_usage(probe).free
    gb = free / 1024**3
    if free < LOW_DISK_BYTES:
        return Check("disk_space", True, t("disk_low", gb=f"{gb:.1f}"), t("disk_low_fix"), warn=True)
    return Check("disk_space", True, t("disk_ok", gb=f"{gb:.0f}"))


def _paired_browsers(t: DoctorTexts) -> Check:
    count = PairingManager().extension_token_count()
    if count:
        return Check("paired_browsers", True, t("paired_ok", count=count))
    return Check("paired_browsers", False, t("paired_none"), t("paired_none_fix"))


def _extension_build(t: DoctorTexts) -> Check:
    """A paired browser whose last reported extension build is not the bundled one still runs old code (the
    extension was not reloaded after an upgrade) and may record nothing. Browsers that never reported a build
    (an older extension) are unknown, not a problem."""
    bundled = extension_builds.bundled()
    live = PairingManager().extension_token_hashes()
    seen = [entry for key, entry in extension_builds.BuildLog().entries().items() if key in live]
    if not bundled:
        return Check("extension_build", True, t("build_no_bundle"))
    if not seen:
        return Check("extension_build", True, t("build_unknown"))
    stale = sorted(
        {
            entry["browser"]
            for entry in seen
            if bundled.get(extension_builds.target_of(entry["build"]) or "", entry["build"]) != entry["build"]
        }
    )
    if stale:
        return Check(
            "extension_build",
            True,
            t("build_stale", browsers=", ".join(stale)),
            t("build_stale_fix"),
            warn=True,
        )
    return Check("extension_build", True, t("build_ok", count=len(seen)))


def _last_session(t: DoctorTexts) -> Check:
    try:
        recent = SessionStore().list(1)
    except Exception as exc:
        return Check(
            "last_session",
            False,
            t("sessions_unreadable", error=exc),
            t("sessions_unreadable_fix", path=paths.sessions_dir()),
        )
    if not recent:
        return Check("last_session", True, t("sessions_none"))
    last = recent[0]
    if last.state == "failed":
        message = t("session_failed", id=last.id, error=last.error or t("session_no_error"))
        return Check("last_session", False, message, t("session_retry_fix", id=last.id))
    state = t(f"state_{last.state}") if f"state_{last.state}" in t else last.state
    return Check("last_session", True, t("session_state", id=last.id, state=state))


def _calendar_fix(t: DoctorTexts, cal: CalendarSettings, code: str) -> str:
    """The fix for a broken calendar: in English exactly ``calendar.fix_for`` (shared with the CLI and the
    API), in Russian the same advice translated."""
    from pleed import calendar  # not at the top: doctor must run even when calendar code cannot load

    if t.lang == "en":
        return calendar.fix_for(cal, code) or ""
    label = repr(cal.label or cal.id)
    key = "calendar_relink_fix" if code in calendar.LINK_ERROR_CODES else "calendar_network_fix"
    return t(key, label=label, id=cal.id)


def _calendars(t: DoctorTexts, settings: Settings) -> Check:
    """Every enabled calendar synced fine last time; a broken one is named with the way to fix it."""
    enabled = [c for c in settings.calendars if c.enabled]
    if not enabled:
        return Check("calendars", True, t("calendars_none"))
    from pleed import calendar  # not at the top: doctor must run even when calendar code cannot load
    from pleed.calendar import cache as calendar_cache

    broken: list[str] = []
    fixes: list[str] = []
    for cal in enabled:
        name = t("calendar_name", label=repr(cal.label or cal.id), id=cal.id)
        if not secrets.get(calendar.secret_name(cal.id)):
            broken.append(t("calendar_no_secret", name=name))
            fixes.append(_calendar_fix(t, cal, "no_secret"))
            continue
        cached = calendar_cache.load(cal.id)
        if cached is None or cached.fetched_at is None:
            broken.append(t("calendar_never_synced", name=name))
            fixes.append(t("calendar_test_fix", id=cal.id))
            continue
        if cached.ok:
            continue
        kept = t("calendar_kept", count=len(cached.events)) if cached.synced_at else ""
        broken.append(t("calendar_failed", name=name, error=cached.error) + kept)
        fixes.append(_calendar_fix(t, cal, cached.error_code or "unexpected"))
    if not broken:
        return Check("calendars", True, t("calendars_ok", count=len(enabled)))
    return Check("calendars", False, "; ".join(broken), "; ".join(dict.fromkeys(fixes)))
