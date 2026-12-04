import tomllib

import pytest
from pydantic import ValidationError

from pleed import config, paths


def test_defaults_roundtrip():
    s = config.load()
    first = config.path().read_text()
    config.save(config.load())
    assert config.path().read_text() == first
    assert tomllib.loads(first)  # valid TOML

    assert s.server.port == 47811
    assert s.platforms["meet"].start == "ask"
    assert set(s.platforms) == {"meet", "telemost", "discord", "zoom"}
    assert [o.type for o in s.outputs] == ["markdown", "json"]
    assert all(o.dir == str(paths.default_output_dir()) for o in s.outputs)
    assert s.recording.keep_audio is True and s.recording.retention_days == 30
    assert s.transcription.engines == ["auto"]
    assert s.general.language == "auto"


def test_load_creates_file_with_defaults():
    assert not config.path().exists()
    config.load()
    assert config.path().exists()
    assert config.path().parent == paths.config_dir()


def test_invalid_start_mode_rejected():
    with pytest.raises(ValidationError) as exc:
        config.Settings.model_validate({"platforms": {"meet": {"start": "sometimes"}}})
    assert "platforms.meet.start" in str(exc.value)


def test_invalid_start_mode_in_file_rejected():
    config.load()
    config.path().write_text('[platforms.meet]\nstart = "sometimes"\n')
    with pytest.raises(ValidationError, match="start"):
        config.load()


def test_partial_platforms_keep_other_defaults():
    config.load()
    config.path().write_text('[platforms.meet]\nstart = "always"\n')
    s = config.load()
    assert s.platforms["meet"].start == "always"
    assert s.platforms["zoom"].start == "ask"


def test_unknown_keys_preserved():
    config.load()
    config.path().write_text(
        '[future]\nflag = true\n[future.nested]\nname = "x"\n\n[server]\nport = 47811\nextra_knob = 3\n'
    )
    config.save(config.load())
    data = tomllib.loads(config.path().read_text())
    assert data["future"] == {"flag": True, "nested": {"name": "x"}}
    assert data["server"]["extra_knob"] == 3


def test_hooks_none_values_omitted():
    config.save(config.load())
    data = tomllib.loads(config.path().read_text())
    assert "run_command" not in data.get("hooks", {})
    assert config.load().hooks.run_command is None


@pytest.mark.parametrize("bad", ["relative/dir", "out", "", "./x"])
def test_output_dir_must_be_absolute_or_home_relative(bad):
    with pytest.raises(ValidationError) as exc:
        config.Settings.model_validate({"outputs": [{"type": "markdown", "dir": bad}]})
    assert "absolute" in str(exc.value)


def test_output_dir_absolute_and_tilde_are_accepted(tmp_path):
    s = config.Settings.model_validate(
        {"outputs": [{"type": "markdown", "dir": str(tmp_path)}, {"type": "json", "dir": "~/notes"}]}
    )
    assert [o.dir for o in s.outputs] == [str(tmp_path), "~/notes"]


@pytest.mark.parametrize("port", [0, -1, 65536, 100000])
def test_server_port_out_of_range_rejected(port):
    with pytest.raises(ValidationError, match="server.port"):
        config.Settings.model_validate({"server": {"port": port}})


@pytest.mark.parametrize("port", [1, 47811, 65535])
def test_server_port_in_range_accepted(port):
    assert config.Settings.model_validate({"server": {"port": port}}).server.port == port


def test_retention_days_zero_is_allowed_negative_is_not():
    """0 = remove the audio as soon as the session is done (see retention.sweep)."""
    assert config.Settings.model_validate({"recording": {"retention_days": 0}}).recording.retention_days == 0
    with pytest.raises(ValidationError, match="retention_days"):
        config.Settings.model_validate({"recording": {"retention_days": -1}})


def test_save_flushes_the_file_to_disk_before_the_rename(monkeypatch):
    """A power cut right after ``save`` must not leave an empty config.toml behind."""
    import os

    calls: list[str] = []
    real_fsync, real_replace = os.fsync, os.replace

    def fsync(fd):
        calls.append("fsync")
        real_fsync(fd)

    def replace(src, dst):
        calls.append("replace")
        real_replace(src, dst)

    monkeypatch.setattr(config.os, "fsync", fsync)
    monkeypatch.setattr(config.os, "replace", replace)
    config.save(config.Settings())
    assert "replace" in calls
    assert calls.index("fsync") < calls.index("replace")  # the data is on disk before the swap
    assert calls.count("fsync") >= 2 or os.name == "nt"  # and the directory entry after it
    assert calls[-1] == "fsync" or os.name == "nt"


def test_save_works_where_a_directory_cannot_be_synced(monkeypatch):
    import os
    import stat

    real_fsync = os.fsync
    synced: list[int] = []

    def fsync(fd):
        if stat.S_ISDIR(os.fstat(fd).st_mode):
            raise OSError(22, "Invalid argument")  # some filesystems refuse fsync on a directory
        synced.append(fd)
        real_fsync(fd)

    monkeypatch.setattr(config.os, "fsync", fsync)
    config.save(config.Settings())
    assert synced
    assert config.load() == config.Settings()


def test_a_step1_run_command_that_does_not_split_keeps_the_config_loadable(caplog):
    hooks_cfg = config.Hooks.model_validate({"run_command": "notify 'unbalanced"})
    assert hooks_cfg.run_command == ["notify 'unbalanced"]  # runs (and fails) visibly, as one program name
    assert "run_command" in caplog.text
