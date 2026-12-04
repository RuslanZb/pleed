"""Hugging Face model cache: is a model there, and fetching it with byte progress.

``huggingface_hub`` is imported inside the functions: it is only present with a local engine's extra.
"""

from __future__ import annotations

import threading
from pathlib import Path
from typing import Any

from pleed.engines.base import Progress

__all__ = ["DownloadCancelled", "cancel", "fetch", "model_cached"]

_cancelled = threading.Event()


class DownloadCancelled(Exception):
    """``cancel()`` was called while a download ran; the partial files stay and a new fetch resumes."""


def cancel() -> None:
    """Stop the running download at its next chunk (the setup wizard calls it on Ctrl-C)."""
    _cancelled.set()


# Files that must exist in a snapshot for it to count as a usable model; each inner tuple is
# alternatives (any one of them).
Required = tuple[tuple[str, ...], ...]


def _complete(directory: Path, required: Required) -> bool:
    return all(any((directory / name).exists() for name in options) for options in required)


def _cached_dir(repo_id: str, allow_patterns: list[str] | None, required: Required) -> str | None:
    if Path(repo_id).is_dir():  # a local model directory
        return repo_id
    try:
        import huggingface_hub

        path = huggingface_hub.snapshot_download(
            repo_id, allow_patterns=allow_patterns, local_files_only=True
        )
    except Exception:  # not installed, or not in the cache (the hub raises several types)
        return None
    return path if _complete(Path(path), required) else None


def model_cached(repo_id: str, allow_patterns: list[str] | None = None, required: Required = ()) -> bool:
    return _cached_dir(repo_id, allow_patterns, required) is not None


def _byte_progress(base: type, repo_id: str, progress: Progress) -> type:
    """A tqdm class for ``snapshot_download`` that sums the byte bars of all files into one
    ``progress(done, total, message)`` call per whole percent.

    huggingface_hub 2.x makes two byte bars with the full size as total: bytes written (the
    reconstruction) and bytes received (the ``….transfer`` bar, whose total it later inflates). Adding
    both doubled the total, so the total comes from the written bytes and «done» is whichever count is
    further along (with Xet the received bytes lead). Every update checks ``cancel()``."""
    bars: list[Any] = []
    state = {"percent": -1}

    class ByteProgress(base):  # type: ignore[misc, valid-type]
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            kwargs["disable"] = True  # no console bars: the daemon reports through ``progress``
            super().__init__(*args, **kwargs)
            self._ct_done = int(kwargs.get("initial") or 0)  # tqdm does not count when disabled
            self._ct_transfer = str(kwargs.get("name") or "").endswith(".transfer")
            self._ct_counts = kwargs.get("unit") == "B"
            if self._ct_counts:
                bars.append(self)

        def update(self, n: float | None = 1) -> Any:
            if _cancelled.is_set():
                if isinstance(threading.current_thread(), threading._DummyThread):
                    return None  # a callback from Xet's own threads: raising there only prints
                raise DownloadCancelled(f"download of {repo_id} cancelled")
            result = super().update(n)
            if self._ct_counts and n:
                self._ct_done += int(n)
                self._report()
            return result

        def _report(self) -> None:
            written = [b for b in bars if not b._ct_transfer]
            received = [b for b in bars if b._ct_transfer]
            total = sum(int(b.total or 0) for b in written or received)
            done = max(sum(b._ct_done for b in written), sum(b._ct_done for b in received))
            done = min(done, total) if total else 0
            percent = done * 100 // total if total else 0
            if percent != state["percent"]:
                state["percent"] = percent
                progress(done, total, f"downloading {repo_id}")

    return ByteProgress


def fetch(repo_id: str, allow_patterns: list[str] | None, progress: Progress, required: Required = ()) -> str:
    """Local path of the model, downloading it first (reporting bytes) if it is not cached."""
    cached = _cached_dir(repo_id, allow_patterns, required)
    if cached is not None:
        progress(None, None, f"model {repo_id} is cached")
        return cached
    import huggingface_hub
    from huggingface_hub.utils import tqdm as hub_tqdm

    _cancelled.clear()
    path = huggingface_hub.snapshot_download(
        repo_id, allow_patterns=allow_patterns, tqdm_class=_byte_progress(hub_tqdm, repo_id, progress)
    )
    return str(path)
