/**
 * Zoom's WASM stack plays the whole meeting through one 2-channel `AudioWorkletNode` connected to its playback
 * target: the `AudioDestinationNode` in Chromium (live probe), or in Firefox, which has no `AudioContext.setSinkId`,
 * a page-made `MediaStreamAudioDestinationNode` whose stream an off-DOM `<audio>` plays with `setSinkId` (live probe
 * in Zen). This hook taps that node by fan-out: it wraps `AudioNode.prototype.connect`
 * and, when such a node is connected to a playback target, adds two connections from it to nodes of our own
 * (a `MediaStreamAudioDestinationNode` for the recorder and an `AnalyserNode` for the energy gate). Nothing of
 * Zoom's graph changes: its own connection is made first with its own arguments, its return value and exceptions
 * are the page's, and we never disconnect or replace anything of Zoom's. `disconnect` is observed (original first)
 * only to know when the tap's source is gone.
 *
 * The hook also reports Zoom's raw microphone (`MediaStreamAudioSourceNode` connected somewhere): the local mic is
 * in Zoom's graph but never in the playback mix, so the adapter can record it as its own lane.
 *
 * The tap is installed in every Zoom page; the adapter records its track only in `wasm` mode. The page bundle must
 * not contain the worklet-registration API name (the build test checks it): only the `AudioWorkletNode` class is named here.
 * Nothing here reads, logs or sends audio data (the analyser is read for one number, the RMS).
 */

export interface PlaybackTap {
  /** The playback mix as a track (2 channels), for the recorder. */
  readonly track: MediaStreamTrack;
  /** RMS 0..1 of the latest 2048 samples. */
  level(): number;
  /** Release our nodes and track; Zoom's graph is untouched. Idempotent. */
  close(): void;
}

export interface AudioGraphHooks {
  /** An `AudioWorkletNode` was connected to a playback target (the destination, or a page-made stream sink). */
  onPlayback(tap: PlaybackTap): void;
  /** That node was disconnected from its playback target (or from everything), or its context closed. */
  onPlaybackGone(tap: PlaybackTap): void;
  /** A `MediaStreamAudioSourceNode` was connected (Zoom's raw getUserMedia mic); once per node. */
  onMicSource(track: MediaStreamTrack): void;
}

export interface AudioGraphWindow {
  AudioNode?: { prototype: object };
  AudioWorkletNode?: Function; // eslint-disable-line @typescript-eslint/no-unsafe-function-type
  AudioDestinationNode?: Function; // eslint-disable-line @typescript-eslint/no-unsafe-function-type
  MediaStreamAudioSourceNode?: Function; // eslint-disable-line @typescript-eslint/no-unsafe-function-type
  MediaStreamAudioDestinationNode?: Function; // eslint-disable-line @typescript-eslint/no-unsafe-function-type
}

type Log = (...args: unknown[]) => void;
type NativeConnect = (this: AudioNode, ...args: unknown[]) => unknown;
type NativeDisconnect = (this: AudioNode, ...args: unknown[]) => void;

const ANALYSER_FFT = 2048;

interface Installed {
  hooks: Set<AudioGraphHooks>;
  /** Source node → its live tap (absent: not tapped, or the tap is gone). */
  taps: WeakMap<object, LiveTap>;
  /** Source nodes whose tap failed to build; not retried until they are disconnected and connected again. */
  failed: WeakSet<object>;
  /** Mic source nodes already reported. */
  mics: WeakSet<object>;
  /** Our own nodes: never run through the hooks' logic. */
  own: WeakSet<object>;
  /** Failure kinds already logged. */
  said: Set<string>;
}
interface LiveTap {
  tap: PlaybackTap;
  /** The playback target the source was tapped on. */
  target: object;
  /** The source went away: release the tap and report it (once). */
  gone(): void;
}

const installed = new WeakMap<object, Installed>();

/** Hook `AudioNode.prototype.connect`/`disconnect` of the page; see the file comment. Never throws. */
export function hookAudioGraph(win: AudioGraphWindow, hooks: AudioGraphHooks, log: Log): void {
  try {
    const proto = win.AudioNode?.prototype as { connect?: NativeConnect; disconnect?: NativeDisconnect } | undefined;
    const nativeConnect = proto?.connect;
    const nativeDisconnect = proto?.disconnect;
    if (!proto || typeof nativeConnect !== "function" || typeof nativeDisconnect !== "function") return;
    const existing = installed.get(proto);
    if (existing) {
      existing.hooks.add(hooks);
      return;
    }
    const state: Installed = {
      hooks: new Set([hooks]),
      taps: new WeakMap(),
      failed: new WeakSet(),
      mics: new WeakSet(),
      own: new WeakSet(),
      said: new Set(),
    };
    installed.set(proto, state);
    const isA = (value: unknown, ctor: Function | undefined): boolean => // eslint-disable-line @typescript-eslint/no-unsafe-function-type
      typeof ctor === "function" && value instanceof ctor;

    /** Runs our side of a hook; its failure is logged once per kind and stays out of the page. */
    const guard = (kind: string, fn: () => void): void => {
      try {
        fn();
      } catch (error) {
        if (state.said.has(kind)) return;
        state.said.add(kind);
        try {
          log(`audio tap ${kind} failed`, error);
        } catch {
          // a logger that throws loses the message, not the page
        }
      }
    };
    const each = (kind: string, call: (hooks: AudioGraphHooks) => void): void => {
      for (const h of state.hooks) guard(kind, () => call(h));
    };

    /** Where Zoom's playout goes: the destination, or (Firefox) a stream sink the page made itself, never ours. */
    const isPlaybackTarget = (target: unknown): boolean =>
      isA(target, win.AudioDestinationNode) ||
      (isA(target, win.MediaStreamAudioDestinationNode) && !state.own.has(target as object));

    const tapPlayback = (node: AudioNode, target: object): void => {
      try {
        const built = buildTap(node, nativeConnect, nativeDisconnect, state.own, {
          released: () => state.taps.delete(node),
          gone: (tap) => each("onPlaybackGone", (h) => h.onPlaybackGone(tap)),
        });
        const live: LiveTap = { ...built, target };
        state.taps.set(node, live);
        each("onPlayback", (h) => h.onPlayback(live.tap));
      } catch (error) {
        state.failed.add(node);
        throw error;
      }
    };

    proto.connect = function (this: AudioNode, ...args: unknown[]): unknown {
      const result = nativeConnect.apply(this, args); // Zoom's own connection first; its value and exceptions are the page's
      if (state.own.has(this)) return result;
      if (isA(this, win.AudioWorkletNode) && isPlaybackTarget(args[0])) {
        if (!state.taps.has(this) && !state.failed.has(this)) guard("build", () => tapPlayback(this, args[0] as object));
      } else if (isA(this, win.MediaStreamAudioSourceNode) && !state.mics.has(this)) {
        state.mics.add(this);
        guard("mic", () => {
          const track = (this as unknown as MediaStreamAudioSourceNode).mediaStream.getAudioTracks()[0];
          if (track) each("onMicSource", (h) => h.onMicSource(track));
        });
      }
      return result;
    };

    proto.disconnect = function (this: AudioNode, ...args: unknown[]): void {
      nativeDisconnect.apply(this, args);
      if (state.own.has(this)) return;
      state.failed.delete(this);
      const tapped = state.taps.get(this);
      if (!tapped) return;
      const target = args[0];
      // No argument or an output index: everything of that output is gone, our fan-out included. A node: only the
      // playback target it was tapped on matters. Anything else (an AudioParam, another node) leaves the playback alone.
      if (target === undefined || typeof target === "number" || target === tapped.target) {
        guard("onPlaybackGone", () => tapped.gone());
      }
    };
  } catch (error) {
    try {
      log("audio hook not installed", error);
    } catch {
      // a logger that throws loses the message, not the page
    }
  }
}

/** Our two extra connections from the playback node, made with the saved natives (so our nodes never reach the wrappers). */
function buildTap(
  node: AudioNode,
  nativeConnect: NativeConnect,
  nativeDisconnect: NativeDisconnect,
  own: WeakSet<object>,
  on: { released(): void; gone(tap: PlaybackTap): void },
): Omit<LiveTap, "target"> {
  // An OfflineAudioContext has no media-stream destination: the build throws, is logged, and the page is unaffected.
  const context = node.context as AudioContext;
  const sink = context.createMediaStreamDestination();
  const analyser = context.createAnalyser();
  analyser.fftSize = ANALYSER_FFT;
  own.add(sink);
  own.add(analyser);
  const track = sink.stream.getAudioTracks()[0];
  if (!track) throw new Error("the tap's stream has no audio track");
  const samples = new Float32Array(ANALYSER_FFT);

  let open = false;
  const detach = (): void => {
    for (const target of [sink, analyser]) {
      try {
        nativeDisconnect.call(node, target); // ours only: disconnect(destination) removes just that connection
      } catch {
        // never connected, or the context is already gone
      }
    }
  };
  const onState = (): void => {
    if (context.state === "closed") live.gone();
  };

  const tap: PlaybackTap = {
    track,
    level(): number {
      if (!open) return 0;
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const sample of samples) sum += sample * sample;
      return Math.sqrt(sum / samples.length);
    },
    close(): void {
      release();
    },
  };
  /** Frees our nodes and track and forgets the tap; true the first time. */
  const release = (): boolean => {
    if (!open) return false;
    open = false;
    context.removeEventListener("statechange", onState);
    detach();
    try {
      track.stop();
    } catch {
      // already stopped
    }
    on.released();
    return true;
  };
  const live: Omit<LiveTap, "target"> = {
    tap,
    gone(): void {
      if (release()) on.gone(tap);
    },
  };

  try {
    nativeConnect.call(node, sink);
    nativeConnect.call(node, analyser);
  } catch (error) {
    detach();
    throw error;
  }
  open = true;
  context.addEventListener("statechange", onState);
  return live;
}
