import { beforeEach, describe, expect, it } from "vitest";
import { MAX_DECODER_ERRORS, MAX_PENDING_WRITES, LaneDecoder, codecMap, redPrimary, type DecodeEnv } from "../src/page/opus";
import type { TapFrame } from "../src/page/tap";

/** RFC 2198 redundant block header: F=1, block PT, 14-bit timestamp offset, 10-bit block length. */
const redHeader = (pt: number, tsOffset: number, length: number) => {
  const bits = (tsOffset << 10) | length;
  return [0x80 | pt, (bits >> 16) & 0xff, (bits >> 8) & 0xff, bits & 0xff];
};
const bytes = (data: Uint8Array | null) => (data ? [...data] : null);

describe("RED (RFC 2198)", () => {
  it("red primary block extracted", () => {
    // one redundant block of 5 bytes, then the primary (1-byte header, last)
    const one = new Uint8Array([...redHeader(111, 960, 5), 111, 1, 2, 3, 4, 5, 9, 8, 7]);
    expect(redHeader(111, 960, 5)).toEqual([0xef, 0x0f, 0x00, 0x05]);
    const block = redPrimary(one)!;
    expect(block.payloadType).toBe(111);
    expect(bytes(block.payload)).toEqual([9, 8, 7]);

    // two redundant blocks, one of them longer than 255 bytes (the 10-bit length spans two bytes)
    const long = Array.from({ length: 300 }, (_, i) => i & 0xff);
    const two = new Uint8Array([...redHeader(111, 1920, 300), ...redHeader(111, 960, 2), 111, ...long, 6, 6, 42, 43]);
    expect(redHeader(111, 1920, 300).slice(1)).toEqual([0x1e, 0x01, 0x2c]);
    expect(bytes(redPrimary(two)!.payload)).toEqual([42, 43]);

    // no redundancy at all: only the primary header
    expect(bytes(redPrimary(new Uint8Array([111, 9, 8, 7]))!.payload)).toEqual([9, 8, 7]);
    expect(redPrimary(new Uint8Array([0x80 | 100, 0, 0, 0, 111, 5]))!.payloadType).toBe(111); // the primary's own PT
  });

  it("rejects malformed RED payloads", () => {
    expect(redPrimary(new Uint8Array([]))).toBeNull();
    expect(redPrimary(new Uint8Array([0xef, 0x0f]))).toBeNull(); // truncated 4-byte header
    expect(redPrimary(new Uint8Array([...redHeader(111, 960, 5)]))).toBeNull(); // no primary header
    expect(redPrimary(new Uint8Array([...redHeader(111, 960, 9), 111, 1, 2]))).toBeNull(); // block longer than the data
  });
});

describe("codec map", () => {
  it("reads payload types from the negotiated parameters, Opus channels from fmtp", () => {
    const map = codecMap([
      { payloadType: 63, mimeType: "audio/red", clockRate: 48000, channels: 2, sdpFmtpLine: "111/111" },
      { payloadType: 111, mimeType: "audio/opus", clockRate: 48000, channels: 2, sdpFmtpLine: "minptime=10;useinbandfec=1" },
      { payloadType: 112, mimeType: "audio/opus", clockRate: 48000, channels: 2, sdpFmtpLine: "minptime=10; stereo=1" },
      { payloadType: 13, mimeType: "audio/CN", clockRate: 8000 },
    ]);
    expect(map.get(63)).toEqual({ codec: "red", channels: 1 });
    expect(map.get(111)).toEqual({ codec: "opus", channels: 1 });
    expect(map.get(112)).toEqual({ codec: "opus", channels: 2 });
    expect(map.get(13)).toEqual({ codec: "audio/cn", channels: 1 });
    expect(codecMap(undefined).size).toBe(0);
  });
});

class FakeAudioDecoder {
  static instances: FakeAudioDecoder[] = [];
  state: "unconfigured" | "configured" | "closed" = "unconfigured";
  configs: AudioDecoderConfig[] = [];
  decoded: { type: string; timestamp: number; data: number[] }[] = [];
  constructor(public init: AudioDecoderInit) {
    FakeAudioDecoder.instances.push(this);
  }
  configure(config: AudioDecoderConfig) {
    this.configs.push(config);
    this.state = "configured";
  }
  decode(chunk: FakeChunk) {
    if (this.state !== "configured") throw new DOMException("not configured", "InvalidStateError");
    this.decoded.push(chunk.init);
  }
  close() {
    if (this.state === "closed") throw new DOMException("closed", "InvalidStateError");
    this.state = "closed";
  }
  /** The decoder fails (like a corrupt packet): it is closed and reports the error. */
  fail(name = "EncodingError") {
    this.state = "closed";
    this.init.error(new DOMException("failed", name));
  }
  /** The browser reclaimed the idle codec (WebCodecs resource reclamation). */
  reclaim() {
    this.fail("QuotaExceededError");
  }
}

class FakeChunk {
  init: { type: string; timestamp: number; data: number[] };
  constructor(init: { type: string; timestamp: number; data: BufferSource }) {
    const view = init.data instanceof ArrayBuffer ? new Uint8Array(init.data) : new Uint8Array((init.data as ArrayBufferView).buffer, (init.data as ArrayBufferView).byteOffset, (init.data as ArrayBufferView).byteLength);
    this.init = { type: init.type, timestamp: init.timestamp, data: [...view] };
  }
}

class FakeGenerator {
  static instances: FakeGenerator[] = [];
  written: unknown[] = [];
  stopped = false;
  desiredSize = 1;
  kind: string;
  constructor(init: { kind: string }) {
    this.kind = init.kind;
    FakeGenerator.instances.push(this);
  }
  writable = {
    getWriter: () => {
      const generator = this; // eslint-disable-line @typescript-eslint/no-this-alias -- the writer's getter reads it
      return {
        get desiredSize() {
          return generator.desiredSize;
        },
        write: async (data: unknown) => void generator.written.push(data),
        close: async () => undefined,
      };
    },
  };
  stop() {
    this.stopped = true;
  }
}

const env = (): DecodeEnv => ({
  AudioDecoder: FakeAudioDecoder as unknown as typeof AudioDecoder,
  EncodedAudioChunk: FakeChunk as unknown as typeof EncodedAudioChunk,
  MediaStreamTrackGenerator: FakeGenerator as unknown as DecodeEnv["MediaStreamTrackGenerator"],
});

const CODECS: RTCRtpCodecParameters[] = [
  { payloadType: 63, mimeType: "audio/red", clockRate: 48000, channels: 2, sdpFmtpLine: "111/111" },
  { payloadType: 111, mimeType: "audio/opus", clockRate: 48000, channels: 2, sdpFmtpLine: "minptime=10;useinbandfec=1" },
];

const frame = (seq: number, payload: number[], pt = 111, rtp = seq * 960): TapFrame => ({
  data: new Uint8Array(payload).buffer,
  contributingSources: [],
  payloadType: pt,
  sequenceNumber: seq & 0xffff,
  rtpTimestamp: rtp >>> 0,
});

let logs: unknown[][];
const log = (...args: unknown[]) => void logs.push(args);
/** The decoder's clock (performance.now(), ms). */
let clockMs = 0;
const clock = () => clockMs;

beforeEach(() => {
  clockMs = 0;
  FakeAudioDecoder.instances = [];
  FakeGenerator.instances = [];
  logs = [];
});

describe("lane decoder", () => {
  it("decodes Opus at 48 kHz into an audio track generator", async () => {
    const decoder = new LaneDecoder(env(), () => CODECS, log, clock);
    expect(FakeGenerator.instances).toHaveLength(1);
    expect(FakeGenerator.instances[0]!.kind).toBe("audio");
    expect(decoder.track).toBe(FakeGenerator.instances[0]);
    expect(decoder.push(frame(1, [1, 2, 3]))).toBe(true);
    const audio = FakeAudioDecoder.instances[0]!;
    expect(audio.configs).toEqual([{ codec: "opus", sampleRate: 48000, numberOfChannels: 1 }]);
    expect(audio.decoded).toEqual([{ type: "key", timestamp: 20_000, data: [1, 2, 3] }]);
    const data = { close: () => undefined };
    audio.init.output(data as unknown as AudioData);
    await Promise.resolve();
    expect(FakeGenerator.instances[0]!.written).toEqual([data]);
  });

  it("takes the primary block out of RED frames", () => {
    const decoder = new LaneDecoder(env(), () => CODECS, log, clock);
    decoder.push(frame(1, [...redHeader(111, 960, 2), 111, 7, 7, 4, 5, 6], 63));
    expect(FakeAudioDecoder.instances[0]!.decoded.map((c) => c.data)).toEqual([[4, 5, 6]]);
  });

  it("decoder gap feeds nothing", () => {
    const decoder = new LaneDecoder(env(), () => CODECS, log, clock);
    const fed = [10, 11, 14, 14, 13, 15].map((seq) => decoder.push(frame(seq, [seq])));
    // 12 and 13 are missing when 14 arrives: nothing is made up for them; a duplicate and a late
    // frame are not fed either (the recorder's continuous clock keeps the time)
    expect(fed).toEqual([true, true, true, false, false, true]);
    expect(FakeAudioDecoder.instances[0]!.decoded.map((c) => c.data[0])).toEqual([10, 11, 14, 15]);
  });

  it("follows sequence numbers and RTP timestamps across their wrap", () => {
    const decoder = new LaneDecoder(env(), () => CODECS, log, clock);
    const start = 2 ** 32 - 960;
    expect(decoder.push(frame(65535, [1], 111, start))).toBe(true);
    expect(decoder.push(frame(65536, [2], 111, start + 960))).toBe(true); // seq 0, rtp 0
    const [a, b] = FakeAudioDecoder.instances[0]!.decoded;
    expect(b!.timestamp - a!.timestamp).toBe(20_000);
  });

  it("re-reads the negotiated codecs for an unknown payload type, and skips frames it cannot use", () => {
    let codecs: RTCRtpCodecParameters[] = [];
    const decoder = new LaneDecoder(env(), () => codecs, log, clock);
    expect(decoder.push(frame(1, [1]))).toBe(false); // nothing negotiated yet
    codecs = CODECS;
    expect(decoder.push(frame(2, [2]))).toBe(true); // renegotiated: read again
    expect(decoder.push(frame(3, [3], 13))).toBe(false); // comfort noise, not Opus
    expect(decoder.push(frame(4, [0x80], 63))).toBe(false); // malformed RED
    expect(decoder.push(frame(5, []))).toBe(false); // empty payload
    expect(FakeAudioDecoder.instances[0]!.decoded.map((c) => c.data)).toEqual([[2]]);
    const said = logs.map((l) => String(l[0]));
    expect(said.filter((s) => s.includes("payload type 111"))).toHaveLength(1);
  });

  it("recreates a failed decoder, and gives up after a few failures in a row", () => {
    const decoder = new LaneDecoder(env(), () => CODECS, log, clock);
    for (let i = 0; i < MAX_DECODER_ERRORS; i++) {
      expect(decoder.push(frame(i + 1, [i]))).toBe(true);
      FakeAudioDecoder.instances.at(-1)!.fail();
    }
    expect(FakeAudioDecoder.instances).toHaveLength(MAX_DECODER_ERRORS);
    expect(decoder.push(frame(99, [9]))).toBe(false);
    expect(FakeAudioDecoder.instances).toHaveLength(MAX_DECODER_ERRORS);
    expect(logs.filter((l) => String(l[0]).includes("gave up"))).toHaveLength(1);
  });

  it("a reclaimed codec is rebuilt on the next frame and does not use up the error budget", () => {
    const decoder = new LaneDecoder(env(), () => CODECS, log, clock);
    for (let i = 0; i < MAX_DECODER_ERRORS + 2; i++) {
      expect(decoder.push(frame(i + 1, [i]))).toBe(true);
      FakeAudioDecoder.instances.at(-1)!.reclaim(); // idle or in a background tab for a while
    }
    expect(decoder.push(frame(50, [5]))).toBe(true);
    expect(FakeAudioDecoder.instances).toHaveLength(MAX_DECODER_ERRORS + 3);
    expect(logs.filter((l) => String(l[0]).includes("gave up"))).toEqual([]);
  });

  it("a decoder found closed before decode() is rebuilt, not treated as a tap error", () => {
    const decoder = new LaneDecoder(env(), () => CODECS, log, clock);
    for (let i = 0; i < MAX_DECODER_ERRORS + 2; i++) {
      expect(decoder.push(frame(i + 1, [i]))).toBe(true);
      FakeAudioDecoder.instances.at(-1)!.state = "closed"; // closed by the browser, its error callback not yet run
    }
    expect(decoder.push(frame(50, [5]))).toBe(true);
    expect(FakeAudioDecoder.instances).toHaveLength(MAX_DECODER_ERRORS + 3);
    expect(FakeAudioDecoder.instances.at(-1)!.decoded.map((c) => c.data)).toEqual([[5]]);
    expect(logs.filter((l) => String(l[0]).includes("gave up"))).toEqual([]);
    expect(logs.filter((l) => String(l[0]).includes("opus decoder failed"))).toEqual([]);
  });

  it("a decoder found closed whose error callback comes later still counts a real failure", () => {
    const decoder = new LaneDecoder(env(), () => CODECS, log, clock);
    let seq = 1;
    for (let i = 0; i < MAX_DECODER_ERRORS; i++) {
      expect(decoder.push(frame(seq++, [i]))).toBe(true);
      const failing = FakeAudioDecoder.instances.at(-1)!;
      failing.state = "closed"; // closed by the browser, the next frame comes before its error callback
      expect(decoder.push(frame(seq++, [i]))).toBe(true); // rebuilt for this frame
      failing.init.error(new DOMException("failed", "EncodingError")); // ... and now it says why
    }
    expect(logs.filter((l) => String(l[0]).includes("gave up"))).toHaveLength(1);
    expect(decoder.push(frame(seq++, [9]))).toBe(false);
  });

  it("a decoder found closed whose late error is a reclamation does not use up the budget", () => {
    const decoder = new LaneDecoder(env(), () => CODECS, log, clock);
    let seq = 1;
    for (let i = 0; i < MAX_DECODER_ERRORS + 2; i++) {
      expect(decoder.push(frame(seq++, [i]))).toBe(true);
      const reclaimed = FakeAudioDecoder.instances.at(-1)!;
      reclaimed.state = "closed";
      expect(decoder.push(frame(seq++, [i]))).toBe(true);
      reclaimed.init.error(new DOMException("reclaimed", "QuotaExceededError"));
    }
    expect(logs.filter((l) => String(l[0]).includes("gave up"))).toEqual([]);
  });

  it("the error budget starts over after any decoded output", () => {
    const decoder = new LaneDecoder(env(), () => CODECS, log, clock);
    let seq = 1;
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < MAX_DECODER_ERRORS - 1; i++) {
        expect(decoder.push(frame(seq++, [1]))).toBe(true);
        FakeAudioDecoder.instances.at(-1)!.fail();
      }
      expect(decoder.push(frame(seq++, [1]))).toBe(true);
      FakeAudioDecoder.instances.at(-1)!.init.output({ close: () => undefined } as unknown as AudioData);
    }
    expect(decoder.push(frame(seq++, [1]))).toBe(true);
    expect(logs.filter((l) => String(l[0]).includes("gave up"))).toEqual([]);
  });

  it("takes timestamps from one source per decoder: RTP, or the injected clock when frames carry none", () => {
    const rtp = new LaneDecoder(env(), () => CODECS, log, clock);
    rtp.push(frame(1, [1])); // rtp 960
    clockMs = 123_456; // never mixed in
    rtp.push({ ...frame(2, [2]), rtpTimestamp: undefined }); // one 20 ms frame later
    rtp.push(frame(3, [3])); // rtp 2880
    expect(FakeAudioDecoder.instances[0]!.decoded.map((c) => c.timestamp)).toEqual([20_000, 40_000, 60_000]);

    const clocked = new LaneDecoder(env(), () => CODECS, log, clock);
    clockMs = 1000;
    clocked.push({ ...frame(1, [1]), rtpTimestamp: undefined });
    clockMs = 1020.5;
    clocked.push(frame(2, [2])); // an RTP stamp on a clock-timed decoder is not mixed in
    expect(FakeAudioDecoder.instances[1]!.decoded.map((c) => c.timestamp)).toEqual([1_000_000, 1_020_500]);
  });

  it("drops decoded audio nobody consumes instead of queueing it without bound", async () => {
    new LaneDecoder(env(), () => CODECS, log, clock).push(frame(1, [1]));
    const generator = FakeGenerator.instances[0]!;
    generator.desiredSize = -MAX_PENDING_WRITES;
    let closed = 0;
    FakeAudioDecoder.instances[0]!.init.output({ close: () => void closed++ } as unknown as AudioData);
    await Promise.resolve();
    expect(generator.written).toEqual([]);
    expect(closed).toBe(1);
    expect(logs.filter((l) => String(l[0]).includes("not being consumed"))).toHaveLength(1);
  });

  it("close stops the decoder and the generator, and is idempotent", () => {
    const decoder = new LaneDecoder(env(), () => CODECS, log, clock);
    decoder.push(frame(1, [1]));
    decoder.close();
    decoder.close();
    expect(FakeAudioDecoder.instances[0]!.state).toBe("closed");
    expect(FakeGenerator.instances[0]!.stopped).toBe(true);
    expect(decoder.push(frame(2, [2]))).toBe(false);
  });
});
