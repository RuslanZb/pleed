"""The guests' microphone for Telemost and Zoom: an init script that replaces `getUserMedia`.

Chrome's `--use-file-for-fake-audio-capture` delivered silence to Telemost in Kuali's tests, and it cannot be
started at a chosen moment. This script feeds the guest wav through a WebAudio `MediaStreamDestination`
instead. Audio requests get a clone of that one destination track, so the call sees a live microphone that is
silent until `window.__pleedStart()` is called (at GO, in every frame): the wav then plays from 0, no
mute gate needed. Video requests go to the original `getUserMedia` (the fake camera).

Playwright fulfils `WAV_ROUTE` with the wav bytes and `Access-Control-Allow-Origin: *` (the call may run in a
cross-origin iframe); `guests.py` does that.

The second init script here (`peer_watch_script`, injected on every platform, Meet included) is a passive
observer of `RTCPeerConnection`: «in the call» is decided by it, not by guessed DOM. Telemost's call toolbar
exists in the waiting room too, so the toolbar alone let the guests start talking before the host admitted them.
"""

from __future__ import annotations

import json
import time
from urllib.parse import urlsplit

WAV_ROUTE = "https://pleed.invalid/guest.wav"

# the hook is looked up by name from the Python side as well
START_HOOK = "__pleedStart"

_SCRIPT = r"""
(() => {
  const md = navigator.mediaDevices;
  if (!md || typeof md.getUserMedia !== "function" || window.__pleedFakeMic) return;
  window.__pleedFakeMic = true;
  const original = md.getUserMedia.bind(md);
  let ready = null;
  let started = false;

  // built on first use: frames that never ask for a microphone fetch nothing
  const build = () => {
    if (!ready) {
      ready = (async () => {
        const ctx = new AudioContext();
        const response = await fetch(__ROUTE__);
        const buffer = await ctx.decodeAudioData(await response.arrayBuffer());
        const destination = ctx.createMediaStreamDestination();
        return { ctx, buffer, destination };
      })();
      ready.catch(() => { ready = null; });  // a failed fetch or decode can be retried by the next call
    }
    return ready;
  };

  md.getUserMedia = async function (constraints) {
    if (!constraints || !constraints.audio) return original(constraints);
    const { ctx, destination } = await build();
    if (ctx.state === "suspended") ctx.resume().catch(() => {});
    const stream = new MediaStream(destination.stream.getAudioTracks().map((track) => track.clone()));
    if (constraints.video) {
      const camera = await original({ video: constraints.video });
      camera.getVideoTracks().forEach((track) => stream.addTrack(track));
    }
    return stream;
  };

  window[__HOOK__] = async () => {
    if (started) return true;
    started = true;
    try {
      const { ctx, buffer, destination } = await build();
      if (ctx.state === "suspended") await ctx.resume().catch(() => {});
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(destination);
      source.start(0);
      return true;
    } catch (error) {
      started = false;  // let the next call try again
      throw error;
    }
  };
})();
"""


PEERS_HOOK = "__pleedPeers"

# Passive: subclasses the native constructor (statics, instanceof and every call keep working), remembers the
# instances, and timestamps the moment each one FIRST reports connected (connectionState "connected" or ice
# connected/completed). It adds two read-only state-change listeners per connection for that timestamp (a poll
# when asked fills in if an event was missed) and changes no behaviour. A page can still tell it apart
# (`Object.getPrototypeOf(pc) !== RTCPeerConnection.prototype`, `toString()` shows source); the extension's own
# hook has the same footprint and Meet did not mind.
# A connected peer connection is what media needs on all three platforms (Meet, Telemost; for Zoom's WASM path
# its audio DataChannel rides on one); a platform that never uses one in the main frame would never count as
# admitted: unverified, pin at the next live run (a PC created in a Worker is not seen either).
# The hook takes `since` (epoch ms, see `mark_now`) and counts a peer connection that is connected now and first
# connected at or after it, whenever it was created: a PC already connected on the prejoin page or in the waiting
# room is not «admitted with media»; one created earlier that connects only after admission is.
_PEER_WATCH = r"""
(() => {
  const Native = window.RTCPeerConnection;
  if (typeof Native !== "function" || window.__pleedPeerWatch) return;
  window.__pleedPeerWatch = true;
  const peers = [];
  const now = () => performance.timeOrigin + performance.now();
  const live = (pc) =>
    pc.connectionState === "connected" || pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed";
  const closed = (pc) => pc.connectionState === "closed" || pc.iceConnectionState === "closed";
  const stamp = (entry) => {
    if (entry.connectedAt === null && live(entry.pc)) entry.connectedAt = now();
  };
  class Watched extends Native {
    constructor(...args) {
      super(...args);
      const entry = { pc: this, created: now(), connectedAt: null };
      peers.push(entry);
      this.addEventListener("connectionstatechange", () => stamp(entry));
      this.addEventListener("iceconnectionstatechange", () => stamp(entry));
    }
  }
  Object.defineProperty(Watched, "name", { value: "RTCPeerConnection" });
  window.RTCPeerConnection = Watched;
  if (window.webkitRTCPeerConnection) window.webkitRTCPeerConnection = Watched;
  window[__HOOK__] = (since) => {
    for (let i = peers.length - 1; i >= 0; i--) {
      if (closed(peers[i].pc)) peers.splice(i, 1);  // finished connections are forgotten
    }
    peers.forEach(stamp);
    const from = typeof since === "number" ? since : 0;
    const rel = (t) => `${Math.round(t - from) >= 0 ? "+" : ""}${Math.round(t - from)}ms`;
    return {
      total: peers.length,
      connected: peers.filter((e) => live(e.pc) && e.connectedAt !== null && e.connectedAt >= from).length,
      // times relative to the join click: negative = before it
      states: peers.map((e) => {
        const timing = typeof since === "number"
          ? ` (created ${rel(e.created)}, connected ${e.connectedAt === null ? "never" : rel(e.connectedAt)})`
          : "";
        return `${e.pc.connectionState}/${e.pc.iceConnectionState}${timing}`;
      }),
    };
  };
})();
"""

_MARK = "() => performance.timeOrigin + performance.now()"


def peer_watch_script() -> str:
    """The init script (runs in every frame) that records the page's RTCPeerConnections, read-only."""
    return _PEER_WATCH.replace("__HOOK__", json.dumps(PEERS_HOOK))


def mark_now(page) -> float:
    """The moment (epoch ms, the page's clock) to pass as `since`: call it right before the Enter / Join click."""
    try:
        return float(page.evaluate(_MARK))
    except Exception:  # the page is navigating: this machine's clock is the same one
        return time.time() * 1000


def peer_reports(page, since: float = 0.0) -> list[dict]:
    """One report per frame: {"url", "total", "connected", "states"}, or {"url", "observer": False} when the frame has none.

    `connected` counts peer connections connected right now that first connected at or after `since`.
    Detached frames are skipped."""
    hook = json.dumps(PEERS_HOOK)
    expression = f"(since) => typeof window[{hook}] === 'function' ? window[{hook}](since) : null"
    reports = []
    for frame in page.frames:
        try:
            report = frame.evaluate(expression, since)
            url = _origin_path(frame.url)
        except Exception:  # a frame that navigated away or is detached
            continue
        if isinstance(report, dict):
            reports.append({"url": url, **report})
        else:
            reports.append({"url": url, "observer": False})
    return reports


def connected_frames(reports: list[dict]) -> int:
    """In how many of the reported frames some counted peer connection is connected."""
    return sum(1 for report in reports if report.get("connected", 0) > 0)


def connected_peer_frames(page, since: float = 0.0) -> int:
    """In how many frames of the page some peer connection that first connected at or after `since` is connected now."""
    return connected_frames(peer_reports(page, since))


def describe_peers(reports: list[dict]) -> str:
    """The reports on one line, for failure messages: what every frame saw (the first live run is the real test)."""
    if not reports:
        return "no frames readable"
    parts = []
    for report in reports:
        if report.get("observer") is False:
            parts.append(f"{report['url']}: no observer")
        else:
            states = ", ".join(report.get("states", [])) or "none"
            parts.append(f"{report['url']}: {report.get('total', 0)} peer(s), {report.get('connected', 0)} connected [{states}]")
    return "; ".join(parts)


def _origin_path(url: str) -> str:
    """origin + path only (no query or fragment: meeting passwords live there)."""
    parts = urlsplit(url)
    return f"{parts.scheme}://{parts.netloc}{parts.path}" if parts.netloc else f"{parts.scheme}:{parts.path}"


def admitted_with_media(ui_present: bool, connected_frames: int) -> bool:
    """In the call = the platform's own in-call UI is shown AND a peer connection is connected somewhere."""
    return ui_present and connected_frames > 0


def fake_mic_script(route: str = WAV_ROUTE) -> str:
    """The init script (runs in every frame) that makes the guest wav the page's microphone."""
    return _SCRIPT.replace("__ROUTE__", json.dumps(route)).replace("__HOOK__", json.dumps(START_HOOK))


def start_in_every_frame(page) -> int:
    """Run the start hook in every frame (the call may live in an iframe); returns in how many frames it succeeded."""
    hook = json.dumps(START_HOOK)
    started = 0
    for frame in page.frames:
        try:
            if frame.evaluate(f"async () => typeof window[{hook}] === 'function' && (await window[{hook}](), true)"):
                started += 1
        except Exception:  # a frame that navigated away or is detached
            continue
    return started
