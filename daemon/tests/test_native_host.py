import io
import json
import xml.etree.ElementTree as ET

import pytest

from pleed import native_host
from pleed.service import windows


@pytest.mark.parametrize(
    ("payload", "allowed"),
    [
        (b'{"action":"start"}', True),
        (b'{"action":"stop"}', False),
        (b'{"action":"start","command":"anything"}', False),
        (b'{"action":"start","path":"anything"}', False),
        (b'{"action":"other","action":"start"}', False),
        (b"[]", False),
        (b"", False),
        (b"!" * 129, False),
        (b"\xff", False),
    ],
)
def test_native_host_only_accepts_a_fixed_start_request(payload, allowed):
    source = io.BytesIO(native_host.HEADER.pack(len(payload)) + payload)
    assert native_host.accepts_request(source) is allowed


def test_truncated_request():
    msg = json.dumps({"action": "start"}).encode()
    assert not native_host.accepts_request(io.BytesIO(native_host.HEADER.pack(len(msg) + 1) + msg))


def test_on_demand_task_has_no_trigger_or_automatic_recovery(monkeypatch):
    monkeypatch.setattr(windows, "_current_user", lambda: "PC\\user")
    task = ET.fromstring(windows.TaskSchedulerManager().render(["python.exe", "-m", "pleed"], on_demand=True))
    ns = {"t": "http://schemas.microsoft.com/windows/2004/02/mit/task"}
    assert task.find("t:Triggers", ns) is None
    settings = task.find("t:Settings", ns)
    assert settings is not None
    assert settings.find("t:RestartOnFailure", ns) is None
    assert settings.findtext("t:AllowStartOnDemand", namespaces=ns) == "true"
    assert settings.findtext("t:StartWhenAvailable", namespaces=ns) == "false"
    assert settings.findtext("t:MultipleInstancesPolicy", namespaces=ns) == "IgnoreNew"
    assert task.findtext("t:Principals/t:Principal/t:RunLevel", namespaces=ns) == "LeastPrivilege"
