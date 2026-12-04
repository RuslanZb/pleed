"""Required packages: an editable install's come from its checkout, not from its install-time metadata."""

from __future__ import annotations

import importlib.metadata
import json

import pytest

from pleed import deps, install_method

APPLE = {"sys_platform": "darwin", "platform_machine": "arm64"}
LINUX = {"sys_platform": "linux", "platform_machine": "x86_64"}
PYPROJECT = """
[project]
name = "pleed"
dependencies = [
    "rich>=13.7",
    "icalendar>=7,<8",
]

[project.optional-dependencies]
mlx = ["mlx-whisper>=0.4; sys_platform == 'darwin' and platform_machine == 'arm64'"]
faster = ["faster-whisper>=1.0"]
openai = []
"""
# What the metadata of an install made before icalendar was added says.
STALE_METADATA = [
    "rich>=13.7",
    "mlx-whisper>=0.4 ; platform_machine == 'arm64' and sys_platform == 'darwin' and extra == 'mlx'",
]
EDITABLE_RECEIPT = """
[tool]
requirements = [{{ name = "pleed", extras = ["mlx", "openai"], editable = "{path}" }}]
"""


def versions(**installed):
    def version(name):
        key = name.lower().replace("-", "_")
        if key in installed:
            return installed[key]
        raise importlib.metadata.PackageNotFoundError(name)

    return version


@pytest.fixture
def checkout(tmp_path):
    source = tmp_path / "checkout" / "daemon"
    source.mkdir(parents=True)
    (source / "pyproject.toml").write_text(PYPROJECT)
    return source


def test_a_requirement_added_to_the_checkout_after_install_is_reported(checkout):
    found = deps.problems(
        requires=STALE_METADATA,
        source=checkout,
        extras=["mlx", "openai"],
        version=versions(rich="14.0", mlx_whisper="0.4.2"),
        environment=APPLE,
    )
    assert found == [deps.Problem("icalendar", "icalendar>=7,<8", None)]
    # the stale metadata alone sees nothing wrong: that was the incident
    stale = deps.problems(
        requires=STALE_METADATA,
        source=None,
        extras=["mlx", "openai"],
        version=versions(rich="14.0", mlx_whisper="0.4.2"),
        environment=APPLE,
    )
    assert stale == []


def test_checkout_extras_follow_the_install_and_the_platform(checkout):
    ok = versions(rich="14", icalendar="7.1")
    assert deps.problems(source=checkout, extras=[], version=ok, environment=APPLE) == []
    assert deps.problems(source=checkout, extras=["mlx"], version=ok, environment=LINUX) == []
    mlx = deps.problems(source=checkout, extras=["mlx", "openai"], version=ok, environment=APPLE)
    assert [p.name for p in mlx] == ["mlx-whisper"]
    faster = deps.problems(source=checkout, extras=["faster"], version=ok, environment=LINUX)
    assert [p.requirement for p in faster] == ["faster-whisper>=1.0"]


def test_an_unreadable_checkout_falls_back_to_the_metadata(tmp_path):
    (tmp_path / "pyproject.toml").write_text("not [valid toml")
    found = deps.problems(requires=["rich>=13.7"], source=tmp_path, extras=[], version=versions())
    assert [p.name for p in found] == ["rich"]


def test_editable_source_from_direct_url_json(checkout, tmp_path):
    direct = json.dumps({"url": checkout.as_uri(), "dir_info": {"editable": True}})
    assert deps.editable_source(direct_url=direct, prefix=tmp_path / "no-receipt") == checkout
    not_editable = json.dumps({"url": checkout.as_uri(), "dir_info": {}})
    assert deps.editable_source(direct_url=not_editable, prefix=tmp_path / "no-receipt") is None
    git = json.dumps({"url": "https://example.com/x.git", "vcs_info": {"vcs": "git"}})
    assert deps.editable_source(direct_url=git, prefix=tmp_path / "no-receipt") is None
    assert deps.editable_source(direct_url="not json", prefix=tmp_path / "no-receipt") is None


def test_editable_source_from_the_uv_receipt(checkout, tmp_path):
    prefix = tmp_path / "tool"
    prefix.mkdir()
    (prefix / "uv-receipt.toml").write_text(EDITABLE_RECEIPT.format(path=checkout.as_posix()))
    assert deps.editable_source(direct_url=None, prefix=prefix) == checkout
    (checkout / "pyproject.toml").unlink()  # a checkout that moved away: nothing to read
    assert deps.editable_source(direct_url=None, prefix=prefix) is None


def test_the_stale_case_gets_the_editable_reinstall_command(checkout, tmp_path, monkeypatch):
    prefix = tmp_path / "tools" / "pleed"
    prefix.mkdir(parents=True)
    (prefix / "uv-receipt.toml").write_text(EDITABLE_RECEIPT.format(path=checkout.as_posix()))

    def tool_plan(extra, packages=None):
        return install_method.plan(
            extra,
            packages or [],
            prefix=prefix,
            executable=str(prefix / "bin" / "python"),
            uv_tool_dir=tmp_path / "tools",
            pipx_venvs=[],
            receipt=install_method._receipt(prefix),
            has_pip=False,
            uv="/usr/bin/uv",
        )

    monkeypatch.setattr(install_method, "current_plan", tool_plan)
    found = deps.problems(
        requires=STALE_METADATA,
        source=deps.editable_source(direct_url=None, prefix=prefix),
        extras=deps.install_extras(prefix),
        version=versions(rich="14.0", mlx_whisper="0.4.2"),
        environment=APPLE,
    )
    assert [p.name for p in found] == ["icalendar"]
    assert deps.repair_command(found) == (
        f"uv tool install --force --editable 'pleed[mlx,openai] @ {checkout.as_uri()}'"
    )


def test_this_dev_checkout_is_detected_as_editable():
    """The test venv itself is an editable install of this checkout (uv sync)."""
    source = deps.editable_source()
    assert source is not None
    assert (source / "pyproject.toml").is_file()
    assert (source / "src" / "pleed" / "deps.py").is_file()
