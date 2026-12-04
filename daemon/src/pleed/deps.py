"""Are the packages pleed needs installed, in versions it accepts? And the command that repairs it.

An editable install (``uv tool install --editable <checkout>``) runs the checkout's newest code with the
packages of the day it was installed: when the code gains a dependency, every command used to fail with a
traceback. Its metadata is as old as the install too, so for an editable install the requirements are read
from the checkout's ``pyproject.toml``; any other install uses its metadata. ``pleed doctor`` reports
problems as the ``dependencies`` check, and the command line prints one line with the reinstall command
instead of a traceback when a package is missing.

This module must work while a dependency is missing, so it imports only the standard library at the top
(``packaging`` is used when it is there, with a small fallback when it is not).
"""

from __future__ import annotations

import importlib.metadata
import json
import os
import platform
import re
import sys
import tomllib
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlsplit
from urllib.request import url2pathname

__all__ = [
    "Problem",
    "editable_source",
    "install_extras",
    "install_startup_hook",
    "problems",
    "repair_command",
    "startup_message",
]

PACKAGE = "pleed"

_NAME = re.compile(r"^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*(.*)$")
_CLAUSE = re.compile(r"^\s*(===|~=|==|!=|<=|>=|<|>)\s*(\S+)\s*$")
_MARKER_TERM = re.compile(r"""^\s*([a-z_]+)\s*(==|!=|<=|>=|<|>)\s*["']([^"']*)["']\s*$""")
_RELEASE = re.compile(r"^\s*v?(\d+(?:\.\d+)*)")
_DETECT: Any = object()  # "find it out" for an argument whose None means "there is none"


@dataclass(frozen=True)
class Problem:
    name: str  # the distribution, as pleed requires it (``icalendar``)
    requirement: str  # what pleed requires, markers dropped (``icalendar>=7,<8``)
    installed: str | None  # the installed version; None when it is not installed at all


# ---- reading requirements (``packaging`` when present, a small fallback otherwise) -------------------


def _environment(overrides: Mapping[str, str] | None) -> dict[str, str]:
    env = {
        "sys_platform": sys.platform,
        "platform_machine": platform.machine(),
        "platform_system": platform.system(),
        "os_name": os.name,
        "python_version": ".".join(map(str, sys.version_info[:2])),
        "python_full_version": platform.python_version(),
        "implementation_name": sys.implementation.name,
    }
    env.update(overrides or {})
    return env


def _release(version: str) -> tuple[int, ...]:
    match = _RELEASE.match(version)
    return tuple(int(part) for part in match.group(1).split(".")) if match else ()


def _compare(left: str, right: str) -> int:
    a, b = _release(left), _release(right)
    width = max(len(a), len(b))
    a, b = a + (0,) * (width - len(a)), b + (0,) * (width - len(b))
    return (a > b) - (a < b)


def _clause_holds(version: str, op: str, wanted: str) -> bool:
    if wanted.endswith(".*"):  # ==1.2.* / !=1.2.*
        prefix = _release(wanted[:-2])
        same = _release(version)[: len(prefix)] == prefix
        return same if op == "==" else not same
    order = _compare(version, wanted)
    if op == "~=":  # ~=1.4.2 means >=1.4.2, ==1.4.*
        prefix = _release(wanted)[:-1]
        return order >= 0 and _release(version)[: len(prefix)] == prefix
    return {
        "==": order == 0,
        "===": version == wanted,
        "!=": order != 0,
        "<=": order <= 0,
        ">=": order >= 0,
        "<": order < 0,
        ">": order > 0,
    }[op]


def _fallback_marker(marker: str, env: Mapping[str, str]) -> bool | None:
    """``a == 'x' and b != 'y'`` only; None for anything else (``or``, parentheses): not judged."""
    if not marker.strip():
        return True
    if " or " in marker or "(" in marker:
        return None
    for term in marker.split(" and "):
        match = _MARKER_TERM.match(term)
        if not match or match.group(1) not in env:
            return None
        name, op, value = match.groups()
        if name.startswith("python") and op not in ("==", "!="):
            if not _clause_holds(env[name], op, value):
                return False
        elif (env[name] == value) != (op == "=="):
            return False
    return True


def _parse(requirement: str, extras: Sequence[str], env: Mapping[str, str]) -> tuple[str, str, Any] | None:
    """``(name, requirement without its marker, test(version) -> bool)`` when the requirement applies to
    this install (its marker holds for one of ``extras`` or for none); None otherwise."""
    spec, _, marker = requirement.partition(";")
    shown = spec.strip().replace(" ", "")
    try:
        from packaging.requirements import Requirement
    except ImportError:
        return _parse_without_packaging(spec, marker, shown, extras, env)
    req = Requirement(requirement)
    if req.marker is not None and not any(req.marker.evaluate({**env, "extra": e}) for e in ("", *extras)):
        return None
    return req.name, shown, lambda version: req.specifier.contains(version, prereleases=True)


def _parse_without_packaging(
    spec: str, marker: str, shown: str, extras: Sequence[str], env: Mapping[str, str]
) -> tuple[str, str, Any] | None:
    if not any(_fallback_marker(marker, {**env, "extra": extra}) for extra in ("", *extras)):
        return None  # false for every extra, or a marker the fallback cannot judge: say nothing
    match = _NAME.match(spec)
    if not match:
        return None
    name, rest = match.groups()
    clauses = [c for c in (_CLAUSE.match(part) for part in rest.split(",") if part.strip()) if c]
    return name, shown, lambda version: all(_clause_holds(version, c[1], c[2]) for c in clauses)


# ---- the install -------------------------------------------------------------------------------------


def _receipt(prefix: Path | None) -> dict[str, Any]:
    """The ``pleed`` entry of uv's ``uv-receipt.toml`` in ``prefix`` (``sys.prefix``); empty when the
    install is not a uv tool."""
    try:
        with ((prefix or Path(sys.prefix)) / "uv-receipt.toml").open("rb") as handle:
            receipt = tomllib.load(handle)
    except (OSError, tomllib.TOMLDecodeError):
        return {}
    requirements = (receipt.get("tool") or {}).get("requirements") or []
    return next((r for r in requirements if isinstance(r, dict) and r.get("name") == PACKAGE), {})


def install_extras(prefix: Path | None = None) -> list[str]:
    """The extras this install was made with (``uv tool install 'pleed[mlx,openai]'``), read from uv's
    receipt; empty when the install cannot tell (pip, pipx, a dev checkout)."""
    return [str(extra) for extra in _receipt(prefix).get("extras") or []]


def _editable_from_direct_url(text: str | None) -> Path | None:
    """PEP 610 ``direct_url.json``: ``{"url": "file:///…", "dir_info": {"editable": true}}``."""
    try:
        data = json.loads(text) if text else None
    except ValueError:
        return None
    if not isinstance(data, dict) or not (data.get("dir_info") or {}).get("editable"):
        return None
    parts = urlsplit(str(data.get("url") or ""))
    if parts.scheme != "file":
        return None
    return Path(url2pathname(unquote(parts.path)))


def editable_source(*, direct_url: str | None = _DETECT, prefix: Path | None = None) -> Path | None:
    """The checkout an editable install runs from (its ``direct_url.json``, else uv's receipt), when it
    still has a ``pyproject.toml``; None for any other install."""
    if direct_url is _DETECT:
        try:
            direct_url = importlib.metadata.distribution(PACKAGE).read_text("direct_url.json")
        except importlib.metadata.PackageNotFoundError:
            direct_url = None
    path = _editable_from_direct_url(direct_url)
    if path is None:
        editable = _receipt(prefix).get("editable")
        path = Path(str(editable)) if editable else None
    if path is not None and (path / "pyproject.toml").is_file():
        return path
    return None


def source_requires(source: Path, extras: Sequence[str]) -> list[str] | None:
    """The requirements in a checkout's ``pyproject.toml``: ``[project].dependencies`` plus the
    ``optional-dependencies`` of ``extras`` (their markers kept, the extra already applied). None when the
    file cannot be read."""
    try:
        with (source / "pyproject.toml").open("rb") as handle:
            project = tomllib.load(handle).get("project") or {}
    except (OSError, tomllib.TOMLDecodeError):
        return None
    optional = project.get("optional-dependencies") or {}
    found = [str(r) for r in project.get("dependencies") or []]
    for extra in extras:
        found += [str(r) for r in optional.get(extra) or []]
    own = re.compile(rf"^\s*{PACKAGE}\b", re.IGNORECASE)  # ``pleed[other]``: its packages are listed too
    return [r for r in dict.fromkeys(found) if not own.match(r)]


def problems(
    *,
    requires: Iterable[str] | None = None,
    extras: Sequence[str] | None = None,
    version: Callable[[str], str] | None = None,
    environment: Mapping[str, str] | None = None,
    source: Path | None = _DETECT,
) -> list[Problem]:
    """The required packages that are missing or in a version pleed does not accept: the base
    requirements plus those of the install's extras. They come from ``source``, the checkout of an editable
    install (found out unless ``requires`` is given), else from ``requires``, pleed's own metadata by
    default. Empty when neither is found."""
    extras = install_extras() if extras is None else extras
    if source is _DETECT:
        source = editable_source() if requires is None else None
    from_source = source_requires(source, extras) if source is not None else None
    if from_source is not None:
        requires = from_source
    elif requires is None:
        try:
            requires = importlib.metadata.requires(PACKAGE) or []
        except importlib.metadata.PackageNotFoundError:
            return []
    version = version or importlib.metadata.version
    env = _environment(environment)
    found: list[Problem] = []
    for requirement in requires:
        try:
            parsed = _parse(requirement, extras, env)
        except Exception:  # a requirement this code cannot read is not the install's problem
            continue
        if parsed is None:
            continue
        name, shown, accepts = parsed
        try:
            installed = version(name)
        except importlib.metadata.PackageNotFoundError:
            found.append(Problem(name, shown, None))
            continue
        if not accepts(installed):
            found.append(Problem(name, shown, installed))
    return found


def repair_command(found: Sequence[Problem]) -> str | None:
    """The command that repairs this install: a uv tool is reinstalled from its source with its extras; a
    pipx or pip install gets the missing packages. None when the install cannot be told."""
    try:
        from pleed import install_method

        plan = install_method.current_plan(None, [p.requirement for p in found])
    except Exception:  # never let the repair advice itself fail
        return None
    if plan.method == "none" or (plan.method != "uv-tool" and not found):
        return None
    return plan.display()


# ---- startup -----------------------------------------------------------------------------------------


def describe(found: Sequence[Problem]) -> str:
    """``icalendar is not installed (needs icalendar>=7,<8); rich 13.0 is installed (needs rich>=13.7)``."""
    parts = [
        f"{p.name} is not installed (needs {p.requirement})"
        if p.installed is None
        else f"{p.name} {p.installed} is installed (needs {p.requirement})"
        for p in found
    ]
    return "; ".join(parts)


def startup_message(error: BaseException) -> str | None:
    """One line for a command that failed to start because a dependency is missing; None when the error
    is not that (the normal traceback is shown then)."""
    if not isinstance(error, ImportError):
        return None
    try:
        found = problems()
    except Exception:
        return None
    if not found:
        return None
    command = repair_command(found)
    fix = f"reinstall it: {command}" if command else "reinstall pleed the way it was installed"
    return f"pleed cannot start: {describe(found)}; {fix}"


def install_startup_hook() -> None:
    """Show :func:`startup_message` instead of the traceback of an uncaught ``ImportError``."""
    previous = sys.excepthook

    def hook(kind: type[BaseException], error: BaseException, tb: Any) -> None:
        message = startup_message(error)
        if message is None:
            previous(kind, error, tb)
        else:
            print(message, file=sys.stderr)

    sys.excepthook = hook
