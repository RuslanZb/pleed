"""Background service of the daemon, per operating system."""

from __future__ import annotations

import sys

from pleed.service.base import ServiceError, ServiceManager, ServiceStatus

__all__ = ["ServiceError", "ServiceManager", "ServiceStatus", "get_manager"]


def get_manager() -> ServiceManager:
    """The service manager of this OS. Linux and Windows are planned for step 6."""
    if sys.platform == "darwin":
        from pleed.service.macos import LaunchdManager

        return LaunchdManager()
    raise NotImplementedError("planned: step 6")
