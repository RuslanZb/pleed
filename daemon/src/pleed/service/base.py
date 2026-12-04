"""The service-manager interface: keep ``pleed serve`` running in the background."""

from __future__ import annotations

from typing import Literal, Protocol

__all__ = ["SERVE_ARGS", "ServiceError", "ServiceManager", "ServiceStatus"]

ServiceStatus = Literal["running", "stopped", "not_installed"]

# What a manager appends to the executable it is given.
SERVE_ARGS = ["serve"]


class ServiceError(RuntimeError):
    """The OS service manager refused or failed; the message carries its own error text."""


class ServiceManager(Protocol):
    def install(self, exe: list[str]) -> None:
        """Register the service and start it, now and at every login. ``exe`` is the command that
        runs pleed (``[sys.executable, "-m", "pleed"]``); the manager appends
        ``serve``. Installing again replaces the previous registration."""
        ...

    def uninstall(self) -> None:
        """Stop and remove the service. Not an error when it is not installed."""
        ...

    def status(self) -> ServiceStatus: ...
