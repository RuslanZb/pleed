"""Synthetic sessions for pipeline tests, in exactly the layout the session store writes.

Audio is generated (tones, silence), encoded to WebM/Opus with PyAV and cut into
"MediaRecorder" chunks the way a browser cuts them: whole Opus frames, a chunk closing at the
first frame that reaches the 2 s timeslice (2000 ms of 20 ms frames, 2040 ms of Chrome's 60 ms
ones), stamped at its audio end on a client clock that may drift against the audio clock.
"""

from __future__ import annotations

import json
import math
import wave
from collections.abc import Iterable, Iterator
from dataclasses import dataclass, field
from pathlib import Path

import av
import numpy as np

from pleed.store import SessionStore

SPEECH_FIXTURE = Path(__file__).parent / "fixtures" / "audio" / "speech_ru.wav"
RATE = 48_000  # what a browser records; the pipeline resamples to 16 kHz
CHUNK_MS = 2000
T0 = 1_796_292_930_000  # client epoch ms of the synthetic recordings
NOW = 1_800_000_000_000  # server epoch ms
SID = "meet-20261203T101530-k3x7"


@dataclass
class Tone:
    centre_s: float  # in audio time (seconds since the recorder started)
    freq: float = 1000.0
    dur_s: float = 0.2
    amp: float = 0.5


def tone_frames(duration_s: float, tones: Iterable[Tone] = (), frame_s: float = 1.0) -> Iterator[np.ndarray]:
    """Mono int16 frames of ``frame_s`` seconds: silence with tone bursts, generated lazily."""
    tones = sorted(tones, key=lambda t: t.centre_s)
    total = int(duration_s * RATE)
    step = int(frame_s * RATE)
    for a in range(0, total, step):
        b = min(total, a + step)
        x = np.zeros(b - a, np.float32)
        for t in tones:
            t0 = int((t.centre_s - t.dur_s / 2) * RATE)
            t1 = int((t.centre_s + t.dur_s / 2) * RATE)
            lo, hi = max(a, t0), min(b, t1)
            if hi > lo:
                n = np.arange(lo, hi)
                x[lo - a : hi - a] = t.amp * np.sin(2 * math.pi * t.freq * n / RATE)
        yield (x * 32767).astype(np.int16)


def write_webm(path: Path, frames: Iterable[np.ndarray], *, frame_ms: int = 20) -> None:
    """Encode mono int16 48 kHz frames to WebM/Opus (``frame_ms`` Opus frames), streaming (no
    full array in memory)."""
    with av.open(str(path), "w", format="webm") as out:
        stream = out.add_stream("libopus", rate=RATE)
        stream.layout = "mono"
        # synthetic audio: encode speed over quality
        stream.options = {"compression_level": "0", "frame_duration": str(frame_ms)}
        pts = 0
        for x in frames:
            frame = av.AudioFrame.from_ndarray(x[None, :], format="s16", layout="mono")
            frame.sample_rate = RATE
            frame.pts = pts
            pts += x.shape[0]
            out.mux(stream.encode(frame))
        out.mux(stream.encode(None))


def load_speech_clip() -> np.ndarray:
    """The committed 6 s TTS clip (speech from 1.0 s to about 4.0 s) as 16 kHz float32."""
    with wave.open(str(SPEECH_FIXTURE)) as w:
        assert w.getframerate() == 16_000 and w.getnchannels() == 1
        pcm = np.frombuffer(w.readframes(w.getnframes()), dtype="<i2")
    return pcm.astype(np.float32) / 32768.0


def speech_frames(duration_s: float, starts: Iterable[float], *, gain: float = 1.0) -> Iterator[np.ndarray]:
    """Frames like ``tone_frames`` with the speech clip's *speech* placed so it begins at each of
    ``starts`` (audio seconds); the clip's own 1 s lead-in is skipped."""
    clip = np.repeat(load_speech_clip()[16_000:], RATE // 16_000)  # 48 kHz, lead-in cut
    total = int(duration_s * RATE)
    x = np.zeros(total, np.float32)
    for s in starts:
        a = int(s * RATE)
        n = min(len(clip), total - a)
        if n > 0:
            x[a : a + n] += clip[:n] * gain
    step = RATE
    for a in range(0, total, step):
        yield (np.clip(x[a : a + step], -1, 1) * 32767).astype(np.int16)


@dataclass
class SynthStream:
    name: str
    kind: str  # lane | participant | mic
    duration_s: float
    tones: list[Tone] = field(default_factory=list)
    recorder_start: int = T0
    drift: float = 1.0  # wall ms per audio ms in the chunk timestamps
    participant: str | None = None
    frame_ms: int = 20  # Opus frame length: Chrome records some tracks with 60 ms frames

    def wall(self, audio_s: float) -> float:
        return self.recorder_start + audio_s * 1000.0 * self.drift

    def added_event(self) -> dict:
        ev = {
            "type": "stream_added",
            "t": self.recorder_start,
            "stream": self.name,
            "kind": self.kind,
            "recorder_start": self.recorder_start,
        }
        if self.participant is not None:
            ev["participant"] = self.participant
        return ev


def start_event(sid: str = SID, started_at: int = T0, code: str = "abc-defg-hij") -> dict:
    return {
        "type": "session_start",
        "protocol": 1,
        "session": sid,
        "platform": "meet",
        "meeting_code": code,
        "title": "Weekly",
        "url": f"https://meet.example.test/{code}",
        "started_at": started_at,
        "ext_version": "0.1.0",
        "browser": "chrome/120",
    }


def write_stream(
    store: SessionStore,
    sid: str,
    spec: SynthStream,
    workdir: Path,
    *,
    frames: Iterable[np.ndarray] | None = None,
) -> None:
    """Encode ``spec`` and hand it to the store as MediaRecorder chunks, like the extension does."""
    webm = workdir / f"{spec.name}.synth.webm"
    frames = frames if frames is not None else tone_frames(spec.duration_s, spec.tones)
    write_webm(webm, frames, frame_ms=spec.frame_ms)
    data = webm.read_bytes()
    cuts = recorder_cuts(webm)
    webm.unlink()
    a = 0
    for seq, (b, audio_end_ms) in enumerate(cuts):
        t = int(spec.wall(audio_end_ms / 1000.0))
        store.put_chunk(sid, spec.name, seq, t, data[a:b], now_ms=NOW)
        a = b


def recorder_cuts(webm: Path, timeslice_ms: int = CHUNK_MS) -> list[tuple[int, float]]:
    """Where a MediaRecorder with this timeslice would cut ``webm``: (byte end, audio ms at the
    end) per chunk. A chunk closes after the first whole frame that reaches the timeslice since
    the last cut; the cut falls before the next frame's bytes (the last chunk runs to the end of
    the file)."""
    with av.open(str(webm)) as c:
        stream = c.streams.audio[0]
        tb = float(stream.time_base) * 1000.0
        packets = [(p.pos, (p.pts + p.duration) * tb) for p in c.demux(stream) if p.size]
    cuts: list[tuple[int, float]] = []
    due = timeslice_ms
    for (_pos, end_ms), nxt in zip(packets, [*packets[1:], None], strict=True):
        if nxt is None:
            cuts.append((webm.stat().st_size, end_ms))
        elif end_ms >= due:
            cuts.append((nxt[0], end_ms))
            due = end_ms + timeslice_ms
    return cuts


def build_session(
    store: SessionStore,
    streams: list[SynthStream],
    events: list[dict] = (),  # type: ignore[assignment]
    *,
    sid: str = SID,
    workdir: Path,
    with_start: bool = True,
) -> Path:
    """Write a session (start event, stream_added events, ``events``, chunks); return its dir."""
    batch = ([start_event(sid)] if with_start else []) + [s.added_event() for s in streams] + list(events)
    store.append_events(sid, batch, now_ms=NOW)
    for s in streams:
        write_stream(store, sid, s, workdir)
    return store.session_dir(sid)


def chunks_of(session_dir: Path, stream: str) -> list[dict]:
    p = session_dir / "streams" / f"{stream}.chunks.jsonl"
    return [json.loads(line) for line in p.read_text().splitlines() if line]
