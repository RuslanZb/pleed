"""Small helpers shared by the ``pleed`` command modules (output, errors, settings, options)."""

from __future__ import annotations

import json
from datetime import datetime
from typing import Annotated, Any

import typer

from pleed import config

__all__ = ["JsonOpt", "YesOpt", "_emit", "_fail", "_load_settings", "_when"]

JsonOpt = Annotated[bool, typer.Option("--json", help="Machine-readable output.")]
YesOpt = Annotated[bool, typer.Option("--yes", "-y", help="Do not ask for confirmation.")]


def _emit(data: Any) -> None:
    typer.echo(json.dumps(data, ensure_ascii=False, indent=2))


def _fail(message: str) -> typer.Exit:
    typer.echo(f"pleed: {message}", err=True)
    return typer.Exit(1)


def _load_settings() -> config.Settings:
    try:
        return config.load()
    except Exception as exc:
        raise _fail(f"invalid settings in {config.path()}: {exc}") from None


def _when(epoch_ms: int | None) -> str:
    if epoch_ms is None:
        return "-"
    return datetime.fromtimestamp(epoch_ms / 1000).strftime("%Y-%m-%d %H:%M")
