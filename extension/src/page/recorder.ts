/**
 * One MediaRecorder per track: track -> MediaStreamSource -> MediaStreamDestination -> Opus/WebM
 * in 2 s chunks, all on a shared AudioContext (a continuous clock, no gaps between chunks). No
 * AudioWorklet: Meet's CSP forbids it, MediaRecorder works under it.
 *
 * The context is asked for 48 kHz. Firefox refuses (NotSupportedError) when the device runs at
 * another rate, e.g. 44.1 kHz: then the page falls back to the context's default rate for good;
 * the daemon decodes any rate. The context is closed when its last recording stops.
 */

import { RECORDER_STOP_TIMEOUT_MS } from "../shared/bridge";
import { bytesToBase64 } from "../shared/messages";

export const MIME_TYPE = "audio/webm;codecs=opus";
export const BITS_PER_SECOND = 32_000;
export const CHUNK_MS = 2000;
export const STOP_TIMEOUT_MS = RECORDER_STOP_TIMEOUT_MS;
/** How long to wait for a suspended context to start running before reporting the start anyway. */
export const CONTEXT_WAIT_MS = 5000;
const SAMPLE_RATE = 48_000;
const GESTURES = ["pointerdown", "keydown", "click"] as const;

export interface Chunk {
  seq: number;
  /** Epoch ms at `dataavailable`. */
  t: number;
  /** WebM/Opus bytes, base64. */
  data: string;
}

export interface StartInfo {
  /** Epoch ms when audio started to flow: the recorder had started and the context was running. */
  at: number;
  /** False when the context was still suspended (no user gesture yet): `at` is then only when we gave up waiting. */
  running: boolean;
}

/** Why a recording ended without being asked to. */
export type RecordingEnd = "error" | "track_ended";

export interface TrackRecording {
  /** Settles when the recorder reported its start (or at the latest after `CONTEXT_WAIT_MS`, or on stop). */
  readonly started: Promise<StartInfo>;
  /** Stops the recorder and resolves once its last chunk was handed to `onChunk`. */
  stop(): Promise<void>;
}

export interface Recorders {
  /** `onEnded` is called once if the recording ends by itself (a recorder error, the track ended),
   *  after its last chunk; never after an explicit `stop()`. */
  start(track: MediaStreamTrack, onChunk: (chunk: Chunk) => void, onEnded?: (reason: RecordingEnd) => void): TrackRecording;
}

/** The page globals the recorders use (a fake in tests). */
export interface RecorderEnv {
  AudioContext: typeof AudioContext;
  MediaRecorder: typeof MediaRecorder;
  MediaStream: typeof MediaStream;
  /** Chrome decodes a remote WebRTC track only while a media element plays it: without one, Web
   *  Audio reads zeros and the contributing sources stop updating. A muted element per track fixes both. */
  Audio?: typeof Audio;
  addEventListener(type: string, listener: () => void, capture: boolean): void;
}

interface SharedContext {
  ctx: AudioContext;
  users: number;
}

export function createRecorders(
  env: RecorderEnv,
  now: () => number = Date.now,
  log: (...args: unknown[]) => void = () => undefined,
): Recorders {
  let current: SharedContext | null = null;
  let defaultRate = false;
  let gesturesHooked = false;
  const open = new Set<SharedContext>();

  // Browsers keep an AudioContext suspended until the user acted on the page; every gesture is a
  // chance to resume it.
  const resume = (shared: SharedContext) => {
    if (shared.ctx.state === "suspended") shared.ctx.resume().catch(() => undefined);
  };
  const resumeAll = () => open.forEach(resume);

  const acquire = (): SharedContext => {
    if (!current) {
      const ctx = defaultRate ? new env.AudioContext() : new env.AudioContext({ sampleRate: SAMPLE_RATE });
      current = { ctx, users: 0 };
      open.add(current);
      if (!gesturesHooked) {
        gesturesHooked = true;
        for (const gesture of GESTURES) env.addEventListener(gesture, resumeAll, true);
      }
    }
    current.users++;
    resume(current);
    return current;
  };
  const release = (shared: SharedContext) => {
    shared.users--;
    if (shared.users > 0) return;
    open.delete(shared);
    if (current === shared) current = null;
    shared.ctx.close().catch(() => undefined);
  };

  return {
    start(track, onChunk, onEnded = () => undefined) {
      const input = new env.MediaStream([track]);
      let shared!: SharedContext;
      let source!: MediaStreamAudioSourceNode;
      const connect = () => {
        shared = acquire();
        try {
          source = shared.ctx.createMediaStreamSource(input);
        } catch (error) {
          current = current === shared ? null : current; // never hand this context to another track
          release(shared);
          throw error;
        }
      };
      try {
        connect();
      } catch (error) {
        if (defaultRate) throw error;
        log("48 kHz audio context refused, using the default rate", error);
        defaultRate = true;
        connect();
      }

      let sink: HTMLAudioElement | null = null;
      let tornDown = false;
      let onTrackEnded: (() => void) | null = null;
      const teardown = () => {
        if (tornDown) return;
        tornDown = true;
        if (onTrackEnded) track.removeEventListener("ended", onTrackEnded);
        source.disconnect();
        if (sink) {
          sink.pause();
          sink.srcObject = null;
        }
        release(shared);
      };

      let recorder!: MediaRecorder;
      let seq = 0;
      // Encoding is async; a chain keeps the chunks in the order they were produced.
      let chain: Promise<void> = Promise.resolve();

      let settle!: (info: StartInfo) => void;
      const started = new Promise<StartInfo>((resolve) => (settle = resolve));
      let waitTimer: ReturnType<typeof setTimeout> | undefined;
      let onState: (() => void) | undefined;
      const settleStart = (running: boolean) => {
        clearTimeout(waitTimer);
        if (onState) shared.ctx.removeEventListener("statechange", onState);
        settle({ at: now(), running });
      };

      let stopping: Promise<void> | null = null;
      const stop = (): Promise<void> => {
        stopping ??= (async () => {
          settleStart(false); // no effect if the start was already reported
          const stopped = new Promise<void>((resolve) => {
            recorder.onstop = () => resolve();
            if (recorder.state === "inactive") resolve();
            else recorder.stop();
          });
          let timer: ReturnType<typeof setTimeout> | undefined;
          const timeout = new Promise<void>((resolve) => (timer = setTimeout(resolve, STOP_TIMEOUT_MS)));
          await Promise.race([stopped, timeout]);
          clearTimeout(timer);
          await chain;
          teardown();
        })();
        return stopping;
      };
      let ended = false;
      const end = (reason: RecordingEnd, detail?: unknown) => {
        if (ended || stopping) return;
        ended = true;
        log(`recording ended: ${reason}`, detail);
        void stop().then(() => onEnded(reason));
      };

      try {
        if (env.Audio) {
          sink = new env.Audio();
          sink.muted = true;
          sink.srcObject = input;
          sink.play().catch((error: unknown) => log("audio sink did not start", error));
        }
        const destination = shared.ctx.createMediaStreamDestination();
        source.connect(destination);
        recorder = new env.MediaRecorder(destination.stream, { mimeType: MIME_TYPE, audioBitsPerSecond: BITS_PER_SECOND });
        recorder.ondataavailable = (event: BlobEvent) => {
          const t = now();
          const blob = event.data;
          if (!blob || blob.size === 0) return;
          const chunkSeq = seq++;
          chain = chain
            .then(async () => onChunk({ seq: chunkSeq, t, data: bytesToBase64(new Uint8Array(await blob.arrayBuffer())) }))
            .catch((error: unknown) => log("chunk dropped", error));
        };
        recorder.onerror = (event) => end("error", event);
        // The start time counts from when audio really flows: the recorder started and the context runs.
        recorder.onstart = () => {
          if (tornDown || stopping) return;
          if (shared.ctx.state === "running") return settleStart(true);
          onState = () => shared.ctx.state === "running" && settleStart(true);
          shared.ctx.addEventListener("statechange", onState);
        };
        // Armed now, not in `onstart`: `started` settles even if the recorder never reports its start.
        waitTimer = setTimeout(() => settleStart(false), CONTEXT_WAIT_MS);
        recorder.start(CHUNK_MS);
      } catch (error) {
        clearTimeout(waitTimer);
        teardown();
        throw error;
      }

      onTrackEnded = () => end("track_ended");
      track.addEventListener("ended", onTrackEnded);
      return { started, stop };
    },
  };
}
