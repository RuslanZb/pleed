/**
 * Turns the encoded audio frames of one receiver into a track the recorder can read: RED
 * (RFC 2198) frames give up their primary block, Opus is decoded with WebCodecs `AudioDecoder`
 * and the decoded `AudioData` is written to a `MediaStreamTrackGenerator`. Payload types come
 * from the receiver's negotiated codecs, never from fixed numbers.
 *
 * A lost packet is not made up: the decoder is fed nothing for the gap, and the recorder's
 * continuous clock keeps the time. Duplicates and late packets are dropped.
 */

import type { TapFrame } from "./tap";

const SAMPLE_RATE = 48_000;
/** After this many decoder failures in a row (no decoded output between them) a lane's decoder is
 *  not recreated any more. A codec the browser reclaimed (`QuotaExceededError`, WebCodecs resource
 *  reclamation of idle or background codecs) is not a failure: it is rebuilt on the next frame. */
export const MAX_DECODER_ERRORS = 3;
/** Samples in one Opus frame at 48 kHz (20 ms, Meet's ptime): the step for a frame without an RTP timestamp. */
const FRAME_SAMPLES = 960;
/** Decoded frames waiting for the generator beyond this (1 s of audio) are dropped, not queued without bound. */
export const MAX_PENDING_WRITES = 50;

/** Chrome's insertable-streams track source (not in the TypeScript DOM library). */
export interface TrackGenerator extends MediaStreamTrack {
  readonly writable: WritableStream<AudioData>;
}
export type TrackGeneratorCtor = new (init: { kind: "audio" | "video" }) => TrackGenerator;

export interface DecodeEnv {
  AudioDecoder: typeof AudioDecoder;
  EncodedAudioChunk: typeof EncodedAudioChunk;
  MediaStreamTrackGenerator: TrackGeneratorCtor;
}

export interface RedPrimary {
  payloadType: number;
  payload: Uint8Array;
}

/** The primary (last) block of an RFC 2198 RED payload, or null when the payload is malformed.
 *  Redundant blocks have a 4-byte header (F=1, PT, 14-bit timestamp offset, 10-bit length), the
 *  primary a 1-byte header (F=0, PT); the block data follows the headers in the same order. */
export function redPrimary(data: Uint8Array): RedPrimary | null {
  let offset = 0;
  let redundant = 0;
  for (;;) {
    const header = data[offset];
    if (header === undefined) return null;
    if ((header & 0x80) === 0) {
      offset += 1;
      const start = offset + redundant;
      if (start > data.length) return null;
      return { payloadType: header & 0x7f, payload: data.subarray(start) };
    }
    if (offset + 4 > data.length) return null;
    redundant += ((data[offset + 2]! & 0x03) << 8) | data[offset + 3]!;
    offset += 4;
  }
}

export interface CodecInfo {
  /** `opus`, `red`, or the lowercased MIME type of anything else. */
  codec: string;
  /** Opus: 2 when the fmtp line says `stereo=1`, else 1. */
  channels: number;
}

/** Payload type → codec, from `RTCRtpReceiver.getParameters().codecs`. */
export function codecMap(codecs: readonly RTCRtpCodecParameters[] | undefined): Map<number, CodecInfo> {
  const map = new Map<number, CodecInfo>();
  for (const { payloadType, mimeType, sdpFmtpLine } of codecs ?? []) {
    const mime = mimeType.toLowerCase();
    const codec = mime === "audio/opus" ? "opus" : mime === "audio/red" ? "red" : mime;
    const stereo = codec === "opus" && /(?:^|;)\s*stereo=1\s*(?:;|$)/.test(sdpFmtpLine ?? "");
    map.set(payloadType, { codec, channels: stereo ? 2 : 1 });
  }
  return map;
}

/** One lane's decoder: feed it the tapped frames, record its `track`. */
export class LaneDecoder {
  readonly track: TrackGenerator;
  private readonly writer: WritableStreamDefaultWriter<AudioData>;
  private codecs = new Map<number, CodecInfo>();
  private decoder: AudioDecoder | null = null;
  /** Decoders found closed before their error callback ran: the callback still counts or forgives. */
  private readonly retired = new WeakSet<AudioDecoder>();
  private channels = 0;
  /** Decoder failures since the last decoded output. */
  private errors = 0;
  /** Where chunk timestamps come from, fixed by the first frame: its RTP timestamp, or the clock when it has none. */
  private timing: "rtp" | "clock" | null = null;
  private lastSeq: number | null = null;
  private lastRtp: number | null = null;
  /** The RTP timestamp unwrapped past 2^32. */
  private rtp = 0;
  private closed = false;
  private readonly said = new Set<string>();

  constructor(
    private readonly env: DecodeEnv,
    private readonly negotiated: () => readonly RTCRtpCodecParameters[] | undefined,
    private readonly log: (...args: unknown[]) => void,
    /** performance.now(), ms: timestamps for frames that carry no RTP timestamp. */
    private readonly now: () => number,
  ) {
    this.track = new env.MediaStreamTrackGenerator({ kind: "audio" });
    this.writer = this.track.writable.getWriter();
  }

  /** True when the frame was handed to the decoder. */
  push(frame: TapFrame): boolean {
    if (this.closed || !this.inSequence(frame.sequenceNumber)) return false;
    const opus = this.opusPayload(frame);
    if (!opus || opus.payload.length === 0) return false;
    const decoder = this.decoderFor(opus.channels);
    if (!decoder) return false;
    decoder.decode(new this.env.EncodedAudioChunk({ type: "key", timestamp: this.timestampUs(frame.rtpTimestamp), data: opus.payload }));
    return true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.decoder && this.decoder.state !== "closed") this.decoder.close();
    this.decoder = null;
    // stop(), not writer.close(): closing the writable ends the track, and the recorder would take
    // that for the end of the lane while the core is still stopping it.
    this.track.stop();
  }

  /** A new sequence number (modulo 2^16) moves on; a duplicate or an older one is dropped. A
   *  jump forward is a gap: nothing is fed for it. */
  private inSequence(seq: number | undefined): boolean {
    if (seq === undefined) return true;
    if (this.lastSeq !== null) {
      const ahead = (seq - this.lastSeq) & 0xffff;
      if (ahead === 0 || ahead >= 0x8000) return false;
    }
    this.lastSeq = seq;
    return true;
  }

  private opusPayload(frame: TapFrame): { payload: Uint8Array; channels: number } | null {
    const data = new Uint8Array(frame.data);
    const info = this.codecFor(frame.payloadType);
    if (!info) return null;
    if (info.codec === "opus") return { payload: data, channels: info.channels };
    if (info.codec !== "red") return null;
    const primary = redPrimary(data);
    if (!primary) {
      this.once("red", "malformed RED payload: frame skipped");
      return null;
    }
    const inner = this.codecFor(primary.payloadType);
    return inner?.codec === "opus" ? { payload: primary.payload, channels: inner.channels } : null;
  }

  /** The codec of a payload type; an unknown one makes it read the negotiated codecs again (a renegotiation). */
  private codecFor(payloadType: number | undefined): CodecInfo | null {
    if (payloadType === undefined) {
      this.once("no-pt", "encoded frame without a payload type: skipped");
      return null;
    }
    let info = this.codecs.get(payloadType);
    if (!info) {
      this.codecs = codecMap(this.negotiated());
      info = this.codecs.get(payloadType);
    }
    if (!info) this.once(`pt-${payloadType}`, `payload type ${payloadType} is not negotiated on this receiver: skipped`);
    return info ?? null;
  }

  private decoderFor(channels: number): AudioDecoder | null {
    if (this.errors >= MAX_DECODER_ERRORS) return null;
    if (this.decoder?.state === "closed") {
      // Closed by the browser before its error callback ran: decode() would throw. Rebuilt now; the
      // late callback still decides whether it was a reclamation or a failure that counts.
      this.retired.add(this.decoder);
      this.decoder = null;
    }
    if (this.decoder && this.channels === channels) return this.decoder;
    if (!this.decoder) {
      const decoder: AudioDecoder = new this.env.AudioDecoder({
        output: (data) => {
          this.errors = 0;
          this.write(data);
        },
        error: (error) => this.onDecoderError(decoder, error),
      });
      this.decoder = decoder;
    }
    this.decoder.configure({ codec: "opus", sampleRate: SAMPLE_RATE, numberOfChannels: channels });
    this.channels = channels;
    return this.decoder;
  }

  private write(data: AudioData): void {
    if ((this.writer.desiredSize ?? 0) <= -MAX_PENDING_WRITES) {
      data.close();
      this.once("backlog", "decoded audio is not being consumed: frames dropped");
      return;
    }
    this.writer.write(data).catch(() => data.close());
  }

  /** A failed decoder is closed by the browser: the next frame gets a new one. A reclaimed codec
   *  always; a real failure only a few times in a row. */
  private onDecoderError(decoder: AudioDecoder, error: unknown): void {
    if (this.decoder === decoder) this.decoder = null;
    else if (!this.retired.delete(decoder)) return; // replaced on purpose (close, channel change)
    if ((error as { name?: unknown } | null)?.name === "QuotaExceededError") {
      this.once("reclaimed", "opus decoder reclaimed by the browser: rebuilt on the next frame");
      return;
    }
    this.errors++;
    this.once("decoder", "opus decoder failed", error);
    if (this.errors >= MAX_DECODER_ERRORS) this.once("gave-up", `opus decoder failed ${this.errors} times: gave up on this lane`);
  }

  /** Chunk timestamp in microseconds, from one source per decoder: the RTP timestamp (48 kHz,
   *  32-bit, unwrapped; a frame without one is one frame after the previous), or the injected clock
   *  when the first frame had no RTP timestamp. */
  private timestampUs(rtpTimestamp: number | undefined): number {
    this.timing ??= rtpTimestamp === undefined ? "clock" : "rtp";
    if (this.timing === "clock") return Math.round(this.now() * 1000);
    if (rtpTimestamp === undefined) rtpTimestamp = ((this.lastRtp ?? 0) + FRAME_SAMPLES) >>> 0;
    if (this.lastRtp === null) this.rtp = rtpTimestamp;
    else {
      const delta = (rtpTimestamp - this.lastRtp) >>> 0;
      this.rtp += delta < 0x8000_0000 ? delta : delta - 0x1_0000_0000;
    }
    this.lastRtp = rtpTimestamp;
    return Math.round((this.rtp * 1_000_000) / SAMPLE_RATE);
  }

  private once(kind: string, ...args: unknown[]): void {
    if (this.said.has(kind)) return;
    this.said.add(kind);
    this.log(...args);
  }
}
