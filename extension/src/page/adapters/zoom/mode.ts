/**
 * Which of Zoom's three audio stacks this meeting uses, decided from evidence (server flags pick the stack per meeting and
 * user): WebRTC 1.0 (one remote track per user), WebRTC 2.0 / WMSC (one peer connection, many recvonly transceivers, an
 * `rt_channel` DataChannel) or WASM (media inside WASM, one mixed playout through an AudioWorklet). The adapter records
 * from exactly one of them, so the same voices are never recorded twice (a mix and per-user tracks).
 *
 * Rules (`ModeTracker.mode`): live per-user remote audio tracks decide (`webrtc1` if any 1.0 track, else `webrtc2`).
 * With none live, the latest evidence decides: a per-user track seen last, an `rt_channel` (`webrtc2`), the audio
 * DataChannel of the live probe (`wasm`), or playback energy for `WASM_ENERGY_MS` in total since the last WebRTC
 * evidence (`wasm`; covers WebTransport/WebSocket media from workers, where no DataChannel shows up). Nothing at all:
 * `unknown`. A WebRTC→WASM failover (`audioBridgeFallback2Wasm`) therefore turns into `wasm` once the per-user tracks
 * end and the WASM evidence arrives; a gap in the tracks alone is not a switch.
 */

export type ZoomMode = "unknown" | "wasm" | "webrtc1" | "webrtc2";

/** The audio DataChannel of the WASM stack. Seen in the live probe. */
export const WASM_AUDIO_CHANNEL = /^ZoomWebclientAudioDataChannel$/;
/** The WMSC control channel. Desk research (wmsc.min.js); unverified live, pin at the first live run. */
export const RT_CHANNEL = "rt_channel";
/** Playback gate open this long in total, with no WebRTC evidence since, means WASM. */
export const WASM_ENERGY_MS = 3000;

export class ModeTracker {
  private live = { webrtc1: 0, webrtc2: 0 };
  /** The latest evidence, whichever kind; with per-user tracks live this is only a fallback. */
  private latest: ZoomMode = "unknown";
  /** Gate-open milliseconds since the last WebRTC evidence. */
  private energyMs = 0;
  private lastAt = 0;
  private lastOpen = false;

  /** A DataChannel was created by the page. */
  dataChannel(label: string, _now: number): void {
    if (label === RT_CHANNEL) this.webrtcEvidence("webrtc2");
    else if (WASM_AUDIO_CHANNEL.test(label)) this.latest = "wasm";
  }

  /** The number of live per-user remote audio tracks, by stack. Call whenever it changes. */
  userTracks(live: { webrtc1: number; webrtc2: number }, _now: number): void {
    this.live = { webrtc1: live.webrtc1, webrtc2: live.webrtc2 };
    if (live.webrtc1 > 0) this.webrtcEvidence("webrtc1");
    else if (live.webrtc2 > 0) this.webrtcEvidence("webrtc2");
  }

  /** The playback tap's gate state at `now`: open = Zoom's mixed playout has sound. Call on every gate sample. */
  playbackEnergy(open: boolean, now: number): void {
    if (this.lastOpen && !this.hasLiveTracks && now > this.lastAt) this.energyMs += now - this.lastAt;
    this.lastAt = now;
    this.lastOpen = open;
    if (this.energyMs >= WASM_ENERGY_MS) this.latest = "wasm";
  }

  get mode(): ZoomMode {
    if (this.live.webrtc1 > 0) return "webrtc1";
    if (this.live.webrtc2 > 0) return "webrtc2";
    return this.latest;
  }

  private get hasLiveTracks(): boolean {
    return this.live.webrtc1 > 0 || this.live.webrtc2 > 0;
  }

  private webrtcEvidence(mode: "webrtc1" | "webrtc2"): void {
    this.latest = mode;
    this.energyMs = 0;
  }
}

/** The window feature the hook needs (the real `window`, or a fake in tests). */
export interface DataChannelWindow {
  RTCPeerConnection?: { prototype: object };
}

/** One entry per wrapped prototype: the callbacks of every `hookDataChannels` call. */
const watchers = new WeakMap<object, Set<(label: string, channel: RTCDataChannel) => void>>();

/**
 * Watch the page's DataChannels: wraps `RTCPeerConnection.prototype.createDataChannel`. The original runs first with the
 * page's `this` and arguments; its result and exceptions are the page's. Afterwards the label is reported with the channel
 * (the hook only reads the label; a listener is the adapter's business). A callback that throws is logged, never the page's.
 * A prototype is wrapped once, however many times this is called (each call adds its callback). Never throws.
 */
export function hookDataChannels(
  win: DataChannelWindow,
  onChannel: (label: string, channel: RTCDataChannel) => void,
  log: (...args: unknown[]) => void,
): void {
  try {
    const proto = win.RTCPeerConnection?.prototype as
      | { createDataChannel?: (...args: unknown[]) => unknown }
      | undefined;
    const original = proto?.createDataChannel;
    if (!proto || typeof original !== "function") return;
    const existing = watchers.get(proto);
    if (existing) {
      existing.add(onChannel);
      return;
    }
    const callbacks = new Set([onChannel]);
    watchers.set(proto, callbacks);
    proto.createDataChannel = function (this: unknown, ...args: unknown[]): unknown {
      const channel = original.apply(this, args);
      for (const callback of callbacks) {
        try {
          callback(String(args[0]), channel as RTCDataChannel);
        } catch (error) {
          safeLog(log, "datachannel tap failed", error);
        }
      }
      return channel;
    };
  } catch (error) {
    safeLog(log, "datachannel hook not installed", error);
  }
}

function safeLog(log: (...args: unknown[]) => void, ...args: unknown[]): void {
  try {
    log(...args);
  } catch {
    // a logger that throws loses the message, not the page
  }
}
