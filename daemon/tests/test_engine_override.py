"""``platforms.<p>.engines`` replaces ``transcription.engines`` for that platform's sessions."""

from __future__ import annotations

import pytest
from test_run import make_session

from pleed import engines
from pleed.config import PlatformSettings, Settings
from pleed.engines import NoEngineAvailable
from pleed.engines.fake import FakeEngine
from pleed.pipeline.run import process


def _settings(**platform_engines) -> Settings:
    return Settings.model_validate(
        {
            "transcription": {"engines": ["fake"]},
            "platforms": {name: {"engines": value} for name, value in platform_engines.items()},
        }
    )


class _Marker(FakeEngine):
    info = FakeEngine.info.model_copy(update={"name": "marker"})


@pytest.fixture
def two_engines(monkeypatch):
    monkeypatch.setitem(engines.registry, "marker", _Marker)


def _names(chain):
    return [type(e) for e in chain]


def test_override_chain_per_platform(two_engines):
    settings = _settings(meet=["marker"], zoom=["marker", "fake"])
    assert _names(engines.resolve_chain(settings)) == [FakeEngine]  # no platform: the global list
    assert _names(engines.resolve_chain(settings, "meet")) == [_Marker]
    assert _names(engines.resolve_chain(settings, "zoom")) == [_Marker, FakeEngine]
    assert _names(engines.resolve_chain(settings, "discord")) == [FakeEngine]  # no override
    assert _names(engines.resolve_chain(settings, "unknown-platform")) == [FakeEngine]


def test_unset_and_empty_override_use_the_global_list(two_engines):
    assert PlatformSettings().engines is None
    assert _names(engines.resolve_chain(_settings(meet=[]), "meet")) == [FakeEngine]


def test_override_gets_the_engine_options():
    settings = Settings.model_validate(
        {
            "transcription": {"engines": ["fake"], "options": {"fake": {"script": ["hello"]}}},
            "platforms": {"meet": {"engines": ["fake"]}},
        }
    )
    [engine] = engines.resolve_chain(settings, "meet")
    assert engine.info.name == "fake"


def test_unknown_override_name_is_reported_like_the_global_one():
    with pytest.raises(NoEngineAvailable) as excinfo:
        engines.resolve_chain(_settings(meet=["nope"]), "meet")
    assert "nope: not installed" in str(excinfo.value)
    broken_global = Settings.model_validate({"transcription": {"engines": ["nope"]}})
    with pytest.raises(NoEngineAvailable) as global_exc:
        engines.resolve_chain(broken_global)
    assert str(excinfo.value) == str(global_exc.value)
    # Other platforms are not affected by a broken override.
    assert _names(engines.resolve_chain(_settings(meet=["nope"]), "zoom")) == [FakeEngine]


def test_pipeline_uses_the_sessions_platform_chain(tmp_path):
    d = make_session(tmp_path)  # a "meet" session
    settings = Settings.model_validate(
        {
            "general": {"language": "en"},
            "transcription": {"engines": ["fake"]},
            "platforms": {"meet": {"engines": ["nope"]}},
        }
    )
    with pytest.raises(NoEngineAvailable, match="nope"):
        process(d, settings)
    settings.platforms["meet"].engines = ["fake"]
    assert process(d, settings).engine == "fake"


def test_settings_schema_and_toml_expose_the_field():
    schema = Settings.model_json_schema()
    prop = schema["$defs"]["PlatformSettings"]["properties"]["engines"]
    assert {"type": "array", "items": {"type": "string"}} in prop["anyOf"]
    assert "engines" not in Settings().model_dump(mode="json", exclude_none=True)["platforms"]["meet"]
    restored = Settings.model_validate(_settings(meet=["fake"]).model_dump(mode="json"))
    assert restored.platforms["meet"].engines == ["fake"]


def test_in_use_marks_include_the_override_chains(two_engines):
    settings = _settings(meet=["marker"])
    in_use = {row["name"] for row in engines.describe_all(settings, include_fake=True) if row["in_chain"]}
    assert in_use == {"fake", "marker"}
    plain = {row["name"] for row in engines.describe_all(_settings(), include_fake=True) if row["in_chain"]}
    assert plain == {"fake"}
