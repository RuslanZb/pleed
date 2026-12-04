import tomllib

from pleed import config, secrets


def test_set_get_delete():
    assert secrets.get("openai") is None
    secrets.set("openai", "sk-x")
    assert secrets.get("openai") == "sk-x"
    secrets.delete("openai")
    assert secrets.get("openai") is None


def test_delete_missing_is_noop():
    secrets.delete("never-set")


def test_service_name(memory_keyring):
    secrets.set("k", "v")
    assert memory_keyring.get_password("pleed", "k") == "v"


def test_secrets_never_written_to_toml():
    secrets.set("openai", "sk-x")
    config.save(config.load())
    text = config.path().read_text()
    assert "sk-x" not in text
    assert "openai" not in tomllib.loads(text).get("secrets", {})
