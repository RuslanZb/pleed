"""Speech-to-text engines: the registry and the resolver of the configured chain."""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING, Any

from pleed import install_method, secrets
from pleed.engines import _whisper, catalog
from pleed.engines.base import (
    AllEnginesFailed,
    Engine,
    EngineInfo,
    NoEngineAvailable,
    PermanentEngineError,
    Progress,
    current_platform,
)
from pleed.engines.deepgram import DeepgramEngine
from pleed.engines.elevenlabs import ElevenLabsEngine
from pleed.engines.fake import FakeEngine
from pleed.engines.faster_whisper import FasterWhisperEngine
from pleed.engines.gigaam import GigaAMEngine
from pleed.engines.groq import GroqEngine
from pleed.engines.mlx_whisper import MlxWhisperEngine
from pleed.engines.openai_api import OpenAIEngine

if TYPE_CHECKING:
    from pleed.config import Settings

__all__ = [
    "AllEnginesFailed",
    "Engine",
    "EngineInfo",
    "NoEngineAvailable",
    "PermanentEngineError",
    "Progress",
    "auto_engine",
    "current_platform",
    "describe_all",
    "registry",
    "resolve_chain",
]

log = logging.getLogger("pleed.engines")

# name -> engine class; ``cls(options)`` builds one with ``[transcription.options.<name>]``.
registry: dict[str, type[Any]] = {
    "fake": FakeEngine,
    "mlx-whisper": MlxWhisperEngine,
    "faster-whisper": FasterWhisperEngine,
    "gigaam": GigaAMEngine,
    "openai": OpenAIEngine,
    "groq": GroqEngine,
    "deepgram": DeepgramEngine,
    "elevenlabs": ElevenLabsEngine,
}


def auto_engine() -> str:
    """The engine ``auto`` stands for: MLX Whisper on Apple silicon, else faster-whisper."""
    return "mlx-whisper" if current_platform() == "darwin-arm64" else "faster-whisper"


def resolve_chain(settings: Settings, platform: str | None = None) -> list[Engine]:
    """Engines to try, in order, from ``transcription.engines`` (empty means ``["auto"]``).

    ``platforms.<platform>.engines``, when set and not empty, replaces the global list for the
    sessions of that platform (``platform`` None, or one without an override, uses the global list).

    A name that is not registered is skipped with a warning (the engine's package is not
    installed). Raises :class:`NoEngineAvailable`, naming each skipped engine and why, when
    nothing is left.
    """
    override = settings.platforms[platform].engines if platform in settings.platforms else None
    names = override or settings.transcription.engines or ["auto"]
    options = settings.transcription.options
    chain: list[Engine] = []
    skipped: list[str] = []
    seen: set[str] = set()
    for configured in names:
        name = auto_engine() if configured == "auto" else configured
        if name in seen:
            continue
        seen.add(name)
        cls = registry.get(name)
        if cls is None:
            reason = f"{name}: not installed (no engine of that name is registered)"
            log.warning("skipping engine %s", reason)
            skipped.append(reason)
            continue
        chain.append(cls(options.get(name, {})))
    if not chain:
        raise NoEngineAvailable("no transcription engine available: " + "; ".join(skipped))
    return chain


def _catalog(cls: Any, name: str) -> list[dict[str, Any]]:
    """The engine's model catalog, each entry with whether it is downloaded already."""
    rows = []
    for info in catalog.MODELS.get(name, ()):
        cached = getattr(cls({"model": info.value}), "model_cached", None)
        rows.append(
            {
                "value": info.value,
                "label": info.label,
                "size_mb": info.size_mb,
                "cached": bool(cached()) if callable(cached) else False,
            }
        )
    return rows


def _install_command(name: str, extra: tuple[str, str] | None, installable: bool) -> str | None:
    """The command that adds the engine's package: an extra of pleed, or (GigaAM) a requirement
    installed on its own."""
    if extra is not None:
        return install_method.install_hint(extra[0]) if installable else None
    requirement = install_method.ENGINE_REQUIREMENTS.get(name)
    if requirement is not None and not _whisper.module_available(requirement[1]):
        return install_method.requirement_hint(name)
    return None


def describe_all(settings: Settings, *, include_fake: bool = False) -> list[dict[str, Any]]:
    """Every registered engine with its availability, for ``/v1/engines``, the CLI and the UI.

    ``in_chain`` is true for engines the configured chain (``auto`` resolved) would use, for any platform
    (the global list and every per-platform override). ``reason``
    says why an engine is unavailable; ``model_cached`` is None for engines without a local model.
    ``key_set`` says whether an API key is stored for an engine that needs one (presence only, the
    key itself is never read into the result or logged), None for engines that need no key.
    ``install_command`` is the command that adds a missing local engine to this install (None when the
    engine is installed or cannot be installed with a command). ``default_model`` is the model used
    when none is set; ``models`` the catalog the page offers (``[{value, label, size_mb, cached}]``,
    empty for engines without one).
    The scripted ``fake`` engine (tests) is left out unless ``include_fake``.
    """
    configured = [settings.transcription.engines or ["auto"]]
    configured += [p.engines for p in settings.platforms.values() if p.engines]  # per-platform overrides
    chosen = {auto_engine() if name == "auto" else name for names in configured for name in names}
    options = settings.transcription.options
    described: list[dict[str, Any]] = []
    for name, cls in registry.items():
        if name == "fake" and not include_fake:
            continue
        engine = cls(options.get(name, {}))
        available, reason = engine.available()
        cached = getattr(engine, "model_cached", None)
        key_name = engine.info.needs_key
        extra = install_method.ENGINE_EXTRAS.get(name)
        runs_here = "any" in engine.info.platforms or current_platform() in engine.info.platforms
        installable = extra is not None and runs_here and not _whisper.module_available(extra[1])
        described.append(
            {
                **engine.info.model_dump(mode="json"),
                "available": available,
                "reason": reason,
                "model_cached": cached() if callable(cached) else None,
                # None also when the keychain cannot be read: neither "stored" nor "missing" is known.
                "key_set": None if key_name is None else secrets.stored(key_name),
                "in_chain": name in chosen,
                "auto": name == auto_engine(),
                "install_command": _install_command(name, extra, installable),
                "default_model": getattr(cls({}), "model", None),
                "models": _catalog(cls, name),
            }
        )
    return described
