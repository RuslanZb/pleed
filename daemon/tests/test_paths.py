from pathlib import Path

from pleed import paths


def test_pleed_home_env(tmp_path, monkeypatch):
    root = tmp_path / "root"
    monkeypatch.setenv("PLEED_HOME", str(root))
    for fn in (paths.config_dir, paths.data_dir, paths.sessions_dir, paths.default_output_dir):
        result = fn()
        assert isinstance(result, Path)
        assert result.is_relative_to(root), fn.__name__
    assert paths.sessions_dir().is_relative_to(paths.data_dir())


def test_defaults_without_env(monkeypatch):
    monkeypatch.delenv("PLEED_HOME", raising=False)
    assert paths.default_output_dir() == Path.home() / "pleed" / "transcripts"
    assert paths.config_dir().name == "pleed"
    assert paths.data_dir().name == "pleed"
    assert paths.sessions_dir() == paths.data_dir() / "sessions"
