/**
 * Encoded-frame tap. Meet in Chrome takes the encoded audio of its receivers with
 * `RTCRtpReceiver.createEncodedStreams()` and decodes it in its own worker without writing the
 * frames back: Chrome's decoder gets nothing, the receiver track is silent and its contributing
 * sources stay empty. The tap wraps `createEncodedStreams` before the page script runs and puts a
 * pass-through TransformStream between the original readable and the page: the page gets exactly
 * the frames it would have got, the same objects in the same order, and the tap gets a copy of each
 * frame's bytes and metadata, decoded into a track per receiver (`opus.ts`).
 *
 * The page's call must never break because of the tap: the original call runs first and its
 * errors are the page's; anything the tap fails at returns the original streams; every frame is
 * enqueued in a `finally`, whatever the tap, its listeners or the logger throw; after
 * `MAX_TAP_ERRORS` the tap detaches from that receiver (logged once).
 *
 * Cost: the page now gets a JS TransformStream readable instead of the native one, so Chrome's
 * transfer optimizer (the native source moving to the page's worker) is bypassed and every frame
 * of the page's own audio passes through the main thread before it reaches the page's worker.
 *
 * The tap exists only where `createEncodedStreams` does and the browser can decode (AudioDecoder,
 * MediaStreamTrackGenerator): elsewhere (Firefox) nothing on the receiver prototype changes, except
 * that a page taking encoded streams without decode support is logged. `RTCRtpScriptTransform`
 * delivers frames inside a page worker the tap cannot reach; where a tap exists its setter is
 * wrapped only to say so once per receiver, so a future Meet switch to it is visible in the log.
 */

import { LaneDecoder, type DecodeEnv, type TrackGeneratorCtor } from "./opus";

/** Errors in the tap of one receiver before it detaches from it. */
export const MAX_TAP_ERRORS = 3;
/** Where an installed tap lives on the receiver prototype: one per window, even if the page script runs twice. */
const TAP_KEY = Symbol.for("pleed.audio-tap");

/** A copy of one encoded frame: its bytes and the metadata the tap uses. */
export interface TapFrame {
  data: ArrayBuffer;
  contributingSources: number[];
  synchronizationSource?: number;
  payloadType?: number;
  sequenceNumber?: number;
  rtpTimestamp?: number;
}

/** A receiver's audio, decoded from its tapped frames. */
export interface TappedAudio {
  /** The decoded audio, for the recorder. */
  readonly track: MediaStreamTrack;
  /** Called for every tapped frame, decodable or not (its CSRCs keep attribution working when
   *  decoding fails). An exception counts as a tap error. */
  onFrame: ((frame: TapFrame) => void) | null;
  /** Called once if the tap detaches from the receiver (no more frames). */
  onDetach: (() => void) | null;
  close(): void;
}

export interface AudioTap {
  /** Calls `callback` once the page has taken the receiver's encoded audio (at once if it already
   *  did). Returns a function that cancels the wait. */
  whenTapped(receiver: object, callback: () => void): () => void;
  /** Starts decoding a tapped receiver; null when the page never took its encoded audio, the tap
   *  detached, or the decoder cannot be built. A second open closes and replaces the first. */
  open(receiver: RTCRtpReceiver): TappedAudio | null;
}

/** The window features the tap needs (the real `window`, or a fake in tests). */
export interface TapWindow {
  RTCRtpReceiver?: { prototype: object };
  RTCRtpScriptTransform?: unknown;
  AudioDecoder?: typeof AudioDecoder;
  EncodedAudioChunk?: typeof EncodedAudioChunk;
  MediaStreamTrackGenerator?: TrackGeneratorCtor;
  TransformStream?: typeof TransformStream;
  /** The clock decoders stamp frames without an RTP timestamp on. */
  performance?: { now(): number };
}

interface EncodedStreams {
  readable: ReadableStream;
  writable: WritableStream;
}
type CreateEncodedStreams = (this: RTCRtpReceiver, ...args: unknown[]) => EncodedStreams;

interface Entry {
  tapped: boolean;
  detached: boolean;
  errors: number;
  sink: ((frame: TapFrame) => void) | null;
  onDetach: (() => void) | null;
  /** The open decoded source, closed when a second open replaces it. */
  current: TappedAudio | null;
  waiters: Set<() => void>;
  said: Set<string>;
}

const isAudio = (receiver: unknown) => (receiver as { track?: { kind?: string } } | null)?.track?.kind === "audio";

function copyFrame(frame: RTCEncodedAudioFrame): TapFrame {
  const meta = frame.getMetadata();
  return {
    data: frame.data.slice(0), // a copy: the page's buffer is never detached
    contributingSources: [...(meta.contributingSources ?? [])],
    synchronizationSource: meta.synchronizationSource,
    payloadType: meta.payloadType,
    sequenceNumber: meta.sequenceNumber,
    rtpTimestamp: meta.rtpTimestamp,
  };
}

/** Installs the tap on the window's receivers. Returns null where it cannot decode (no
 *  `AudioDecoder` or `MediaStreamTrackGenerator`, e.g. Firefox) or there is nothing to tap; then
 *  lanes keep the receiver track. Never throws. */
export function installAudioTap(win: TapWindow, log: (...args: unknown[]) => void): AudioTap | null {
  // A logger that throws must not break anything: the tap logs from inside the page's calls.
  const say = (...args: unknown[]) => {
    try {
      log(...args);
    } catch {
      // nothing to do: the message is lost, the page is not
    }
  };
  try {
    return install(win, say);
  } catch (error) {
    say("encoded-frame tap not installed", error);
    return null;
  }
}

function install(win: TapWindow, log: (...args: unknown[]) => void): AudioTap | null {
  const proto = win.RTCRtpReceiver?.prototype as (Record<PropertyKey, unknown> & object) | undefined;
  if (!proto) return null;
  if (Object.prototype.hasOwnProperty.call(proto, TAP_KEY)) return proto[TAP_KEY] as AudioTap | null;
  const original = proto.createEncodedStreams as CreateEncodedStreams | undefined;
  if (typeof original !== "function") return null; // nothing to tap (Firefox): the prototype stays as it is

  const decode: DecodeEnv | null =
    win.AudioDecoder && win.EncodedAudioChunk && win.MediaStreamTrackGenerator && win.TransformStream
      ? { AudioDecoder: win.AudioDecoder, EncodedAudioChunk: win.EncodedAudioChunk, MediaStreamTrackGenerator: win.MediaStreamTrackGenerator }
      : null;
  const Transform = win.TransformStream;
  const perf = win.performance;
  const now = perf ? () => perf.now() : () => Date.now();

  const entries = new WeakMap<object, Entry>();
  const entryOf = (receiver: object): Entry => {
    let entry = entries.get(receiver);
    if (!entry) {
      entry = { tapped: false, detached: false, errors: 0, sink: null, onDetach: null, current: null, waiters: new Set(), said: new Set() };
      entries.set(receiver, entry);
    }
    return entry;
  };
  const once = (entry: Entry, kind: string, ...args: unknown[]) => {
    if (entry.said.has(kind)) return;
    entry.said.add(kind);
    log(...args);
  };

  /** One frame through the tap: a copy to the sink, errors counted. Never touches the frame. */
  const tapFrame = (entry: Entry, frame: RTCEncodedAudioFrame) => {
    if (entry.detached || !entry.sink) return;
    try {
      entry.sink(copyFrame(frame));
      entry.errors = 0; // the budget is for errors in a row: a passing hiccup does not add up over a call
    } catch (error) {
      entry.errors++;
      if (entry.errors < MAX_TAP_ERRORS) return;
      entry.detached = true;
      entry.sink = null;
      once(entry, "detached", `encoded-frame tap detached from a receiver after ${entry.errors} errors; its lane gets no more audio`, error);
      const onDetach = entry.onDetach;
      entry.onDetach = null;
      try {
        onDetach?.();
      } catch (detachError) {
        log("encoded-frame tap detach listener failed", detachError);
      }
    }
  };

  const tapStreams = (receiver: RTCRtpReceiver, streams: EncodedStreams): EncodedStreams => {
    if (!isAudio(receiver)) return streams;
    const entry = entryOf(receiver);
    if (!decode || !Transform) {
      once(entry, "skip", "page took a receiver's encoded audio but this browser cannot decode it (no AudioDecoder or MediaStreamTrackGenerator): its lane stays silent");
      return streams;
    }
    const through = new Transform<RTCEncodedAudioFrame, RTCEncodedAudioFrame>({
      transform(frame, controller) {
        try {
          tapFrame(entry, frame);
        } catch {
          // already counted where it can be; the frame goes on regardless
        } finally {
          controller.enqueue(frame);
        }
      },
    });
    // Cancellation by the page and errors of the source travel through the pipe like before.
    streams.readable.pipeTo(through.writable).catch(() => undefined);
    entry.tapped = true;
    // Told after the page's call returned: nothing of ours runs inside it.
    queueMicrotask(() => {
      const waiters = [...entry.waiters];
      entry.waiters.clear();
      for (const waiter of waiters) {
        try {
          waiter();
        } catch (error) {
          log("encoded-frame tap listener failed", error);
        }
      }
    });
    return { ...streams, readable: through.readable };
  };

  {
    const wrapped = function (this: RTCRtpReceiver, ...args: unknown[]): EncodedStreams {
      const streams = original.apply(this, args);
      try {
        return tapStreams(this, streams);
      } catch (error) {
        log("encoded-frame tap failed; the page gets its frames untouched", error);
        return streams;
      }
    };
    Object.defineProperty(wrapped, "name", { value: "createEncodedStreams" });
    Object.defineProperty(proto, "createEncodedStreams", { value: wrapped, writable: true, configurable: true, enumerable: true });
  }

  const tap: AudioTap | null = decode
    ? {
        whenTapped(receiver, callback) {
          const entry = entryOf(receiver);
          if (entry.tapped && !entry.detached) {
            callback();
            return () => undefined;
          }
          entry.waiters.add(callback);
          return () => void entry.waiters.delete(callback);
        },
        open(receiver) {
          const entry = entries.get(receiver);
          if (!entry?.tapped || entry.detached) return null;
          let decoder: LaneDecoder;
          try {
            decoder = new LaneDecoder(decode, () => receiver.getParameters().codecs, log, now);
          } catch (error) {
            once(entry, "decoder", "cannot build a decoder for a tapped receiver; its lane stays on the receiver track", error);
            return null;
          }
          const audio: TappedAudio = {
            track: decoder.track,
            onFrame: null,
            onDetach: null,
            close() {
              if (entry.current === audio) {
                entry.current = null;
                entry.sink = null;
                entry.onDetach = null;
              }
              decoder.close();
            },
          };
          // Activity first and for every frame, decodable or not; then the decoder. Either may
          // throw (a tap error), the other still runs.
          const sink = (frame: TapFrame) => {
            let failure: unknown = null;
            try {
              audio.onFrame?.(frame);
            } catch (error) {
              failure = error;
            }
            decoder.push(frame);
            if (failure) throw failure;
          };
          const previous = entry.current;
          if (previous) {
            log("a tapped receiver was opened twice; the first decoder is closed and replaced");
            previous.close();
          }
          entry.current = audio;
          entry.sink = sink;
          entry.onDetach = () => audio.onDetach?.();
          return audio;
        },
      }
    : null;
  if (tap) wrapScriptTransformSetter(win, proto, (receiver) =>
    once(entryOf(receiver), "script", "page set an RTCRtpScriptTransform on an audio receiver: its frames go to a worker the tap cannot see; its lane may be silent"),
  );
  Object.defineProperty(proto, TAP_KEY, { value: tap, configurable: true });
  return tap;
}

/** Wraps the `transform` setter to report a script transform on an audio receiver. Log only. */
function wrapScriptTransformSetter(win: TapWindow, proto: object, report: (receiver: object) => void): void {
  if (typeof win.RTCRtpScriptTransform !== "function") return;
  const transform = Object.getOwnPropertyDescriptor(proto, "transform");
  const setTransform = transform?.set;
  if (!transform?.configurable || !setTransform) return;
  Object.defineProperty(proto, "transform", {
    ...transform,
    set(this: RTCRtpReceiver, value: unknown) {
      setTransform.call(this, value);
      try {
        if (value && isAudio(this)) report(this);
      } catch {
        // the page's assignment already happened; nothing of ours may break it
      }
    },
  });
}
