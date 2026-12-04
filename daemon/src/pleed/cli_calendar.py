"""``pleed calendar add|list|test|remove``: calendars whose events name the calls.

The secret iCal address is asked with hidden input and goes only to the keychain; nothing printed
here ever shows more of it than ``https://host/…``.
"""

from __future__ import annotations

from typing import Annotated, Any

import typer

from pleed import calendar, config, secrets
from pleed.cli_common import JsonOpt, YesOpt, _emit, _fail, _load_settings, _when

calendar_app = typer.Typer(
    name="calendar", help="Calendars that name the calls (secret iCal links).", no_args_is_help=True
)


def _sync_line(last: dict[str, Any] | None) -> str:
    if last is None:
        return "never synced"
    when = _when(last["at"])
    if last["ok"]:
        return f"synced {when}, {last['event_count']} event(s)"
    return f"FAILED {when}: {last['error']} (keeping {last['event_count']} event(s) from the last good sync)"


@calendar_app.command("add")
def calendar_add(
    label: Annotated[str | None, typer.Option(help="Name shown for it (default: the feed's name).")] = None,
    email: Annotated[
        list[str] | None,
        typer.Option(
            "--email",
            help="Your address in this calendar (repeatable); events you declined are ignored. "
            "Default: the feed's name when it is an address.",
        ),
    ] = None,
    calendar_id: Annotated[
        str | None, typer.Option("--id", help="Replace the secret link of this existing calendar.")
    ] = None,
    as_json: JsonOpt = False,
) -> None:
    """Add a calendar by its secret iCal address (asked with hidden input, kept in the keychain).

    Google Calendar: Settings, the calendar, «Integrate calendar», «Secret address in iCal format».
    """
    settings = _load_settings()
    if calendar_id is not None and calendar_id not in {c.id for c in settings.calendars}:
        raise _fail(f"no calendar {calendar_id!r} to update (see `pleed calendar list`)")
    url = typer.prompt("Secret iCal address", hide_input=True).strip()
    if not url:
        raise _fail("no address given; nothing was stored")
    try:
        cal = calendar.add(
            config.load, config.save, url, label=label, self_emails=email, calendar_id=calendar_id
        )
    except calendar.FeedError as exc:
        raise _fail(f"this address does not work: {exc}. Nothing was stored.") from None
    except ValueError as exc:
        raise _fail(str(exc)) from None
    info = calendar.describe(cal)
    if as_json:
        _emit(info)
        return
    typer.echo(
        f"{'Updated' if calendar_id else 'Added'} calendar {cal.label!r} (id {cal.id}), {info['url_hint']}"
    )
    typer.echo(f"  {_sync_line(info['last_sync'])}")
    typer.echo(f"  your addresses: {', '.join(cal.self_emails) or 'none (declined events are not filtered)'}")
    typer.echo(
        f"The secret link is in the system keychain as {secrets.SERVICE}/{calendar.secret_name(cal.id)}."
    )


@calendar_app.command("list")
def calendar_list(as_json: JsonOpt = False) -> None:
    """Configured calendars and how their last sync went."""
    rows = [calendar.describe(c) for c in _load_settings().calendars]
    if as_json:
        _emit(rows)
        return
    if not rows:
        typer.echo("No calendars. Add one with `pleed calendar add`.")
    for row in rows:
        state = "" if row["enabled"] else "  [disabled]"
        typer.echo(f"{row['id']:<16} {row['label']}  {row['url_hint'] or '(no link stored)'}{state}")
        typer.echo(f"{'':<16} {_sync_line(row['last_sync'])}")
        if row["last_sync"] and row["last_sync"]["fix"]:
            typer.echo(f"{'':<16} fix: {row['last_sync']['fix']}")


@calendar_app.command("test")
def calendar_test(
    calendar_id: Annotated[str, typer.Argument(metavar="ID")], as_json: JsonOpt = False
) -> None:
    """Sync a calendar now and show the next three events."""
    settings = _load_settings()
    try:
        cal = calendar.find(settings, calendar_id)
    except calendar.CalendarError as exc:
        raise _fail(str(exc)) from None
    result = calendar.report(cal, calendar.sync(cal))
    if as_json:
        _emit(result)
    else:
        if result["ok"]:
            typer.echo(
                f"{cal.label} ({cal.id}): ok, {result['event_count']} event(s) "
                "from two days back to two weeks ahead"
            )
        else:
            typer.echo(f"{cal.label} ({cal.id}): FAILED: {result['error']}")
            typer.echo(f"  fix: {result['fix']}")
        if result["next"]:
            typer.echo("Next:" if result["ok"] else "Next (from the last good sync):")
        for event in result["next"]:
            link = "call link" if event["has_call_link"] else "no call link"
            typer.echo(f"  {event['start']}  {event['title'] or '(no title)'}  [{link}]")
    if not result["ok"]:
        raise typer.Exit(1)


@calendar_app.command("remove")
def calendar_remove(calendar_id: Annotated[str, typer.Argument(metavar="ID")], yes: YesOpt = False) -> None:
    """Remove a calendar, its secret link from the keychain and its cached events."""
    settings = _load_settings()
    try:
        cal = calendar.find(settings, calendar_id)
    except calendar.CalendarError as exc:
        raise _fail(str(exc)) from None
    if not yes:
        typer.confirm(f"Remove calendar {cal.label!r} ({cal.id})?", abort=True)
    calendar.remove(config.load, config.save, cal.id)
    typer.echo(f"Removed calendar {cal.label!r} ({cal.id}).")
