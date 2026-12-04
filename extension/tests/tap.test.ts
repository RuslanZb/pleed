import { beforeEach, describe, expect, it } from "vitest";
import { MAX_TAP_ERRORS, installAudioTap, type TapFrame, type TapWindow } from "../src/page/tap";

const CODECS: RTCRtpCodecParameters[] = [
  { payloadType: 63, mimeType: "audio/red", clockRate: 48000, channels: 2, sdpFmtpLine: "111/111" },
  { payloadType: 111, mimeType: "audio/opus", clockRate: 48000, channels: 2, sdpFmtpLine: "minptime=10;useinbandfec=1" },
];

/** An RTCEncodedAudioFrame as Chrome hands it to the page. */
class FakeFrame {
  constructor(
    public data: ArrayBuffer,
    private readonly meta: RTCEncodedAudioFrameMetadata,
  ) {}
  getMetadata() {
    return this.meta;
  }
}
const frameOf = (seq: number, csrcs: number[] = [], payload = [seq, 1, 2]) =>
  new FakeFrame(new Uint8Array(payload).buffer, {
    synchronizationSource: 4242,
    contributingSources: csrcs,
    payloadType: 111,
    sequenceNumber: seq,
    rtpTimestamp: seq * 960,
  });

/** A fresh RTCRtpReceiver class per test: the tap wraps its prototype. */
function receiverClass() {
  return class FakeReceiver {
    track = { kind: "audio" as string };
    created: { readable: ReadableStream; writable: WritableStream } | null = null;
    push: (frame: FakeFrame) => void = () => undefined;
    cancelled = false;
    getParameters() {
      return { codecs: CODECS };
    }
    createEncodedStreams() {
      if (this.created) throw new DOMException("Encoded streams already created", "InvalidStateError");
      const readable = new ReadableStream<FakeFrame>({
        start: (controller) => void (this.push = (frame) => controller.enqueue(frame)),
        cancel: () => void (this.cancelled = true),
      });
      this.created = { readable, writable: new WritableStream() };
      return this.created;
    }
  };
}
type ReceiverClass = ReturnType<typeof receiverClass>;
type Receiver = InstanceType<ReceiverClass>;

class FakeAudioDecoder {
  static decoded = 0;
  static instances: FakeAudioDecoder[] = [];
  state = "unconfigured";
  constructor(public init: AudioDecoderInit) {
    FakeAudioDecoder.instances.push(this);
  }
  configure() {
    this.state = "configured";
  }
  decode() {
    FakeAudioDecoder.decoded++;
  }
  close() {
    this.state = "closed";
  }
}
class FakeChunk {
  constructor(public init: unknown) {}
}
class FakeGenerator {
  stopped = false;
  constructor(public init: { kind: string }) {}
  writable = { getWriter: () => ({ desiredSize: 1, write: async () => undefined, close: async () => undefined }) };
  stop() {
    this.stopped = true;
  }
}

let logs: unknown[][];
const log = (...args: unknown[]) => void logs.push(args);

function win(Receiver: ReceiverClass, overrides: Partial<TapWindow> = {}): TapWindow {
  return {
    RTCRtpReceiver: Receiver as unknown as TapWindow["RTCRtpReceiver"],
    AudioDecoder: FakeAudioDecoder as unknown as typeof AudioDecoder,
    EncodedAudioChunk: FakeChunk as unknown as typeof EncodedAudioChunk,
    MediaStreamTrackGenerator: FakeGenerator as unknown as TapWindow["MediaStreamTrackGenerator"],
    TransformStream,
    ...overrides,
  };
}

const streamsOf = (receiver: Receiver) =>
  (receiver as unknown as { createEncodedStreams(): { readable: ReadableStream; writable: WritableStream } }).createEncodedStreams();

async function read(readable: ReadableStream, count: number): Promise<unknown[]> {
  const reader = readable.getReader();
  const out: unknown[] = [];
  for (let i = 0; i < count; i++) out.push((await reader.read()).value);
  reader.releaseLock();
  return out;
}

const asReceiver = (receiver: Receiver) => receiver as unknown as RTCRtpReceiver;

beforeEach(() => {
  logs = [];
  FakeAudioDecoder.decoded = 0;
  FakeAudioDecoder.instances = [];
});

describe("encoded-frame tap", () => {
  it("tap passes every frame through unchanged and in order", async () => {
    const Receiver = receiverClass();
    const tap = installAudioTap(win(Receiver), log)!;
    expect(tap).not.toBeNull();
    const receiver = new Receiver();
    let tappedAt = 0;
    tap.whenTapped(receiver, () => tappedAt++);

    const streams = streamsOf(receiver);
    expect(streams.writable).toBe(receiver.created!.writable); // the page writes back to the original
    expect(streams.readable).not.toBe(receiver.created!.readable);
    expect(streams.readable).toBeInstanceOf(ReadableStream); // a TransformStream end: transferable to a worker
    expect(tappedAt).toBe(0); // told after the page's call returned
    await Promise.resolve();
    expect(tappedAt).toBe(1);

    const audio = tap.open(asReceiver(receiver))!;
    const copies: TapFrame[] = [];
    audio.onFrame = (frame) => void copies.push(frame);
    const frames = [1, 2, 3, 4, 5].map((seq) => frameOf(seq, [seq * 10, 7]));
    for (const frame of frames) receiver.push(frame);
    const passed = await read(streams.readable, frames.length);

    expect(passed).toEqual(frames);
    passed.forEach((frame, i) => expect(frame).toBe(frames[i])); // the very same objects, in order
    for (const frame of frames) expect(frame.data.byteLength).toBe(3); // copied, never detached
    expect(copies.map((c) => c.sequenceNumber)).toEqual([1, 2, 3, 4, 5]);
    expect(copies[0]).toEqual({
      data: new Uint8Array([1, 1, 2]).buffer,
      synchronizationSource: 4242,
      contributingSources: [10, 7],
      payloadType: 111,
      sequenceNumber: 1,
      rtpTimestamp: 960,
    });
    expect(copies[0]!.data).not.toBe(frames[0]!.data);
    expect(FakeAudioDecoder.decoded).toBe(5);
    expect(logs).toEqual([]);
  });

  it("passes frames through when nobody listens, and leaves video receivers alone", async () => {
    const Receiver = receiverClass();
    installAudioTap(win(Receiver), log);
    const receiver = new Receiver();
    const streams = streamsOf(receiver);
    const frames = [frameOf(1), frameOf(2)];
    for (const frame of frames) receiver.push(frame);
    expect(await read(streams.readable, 2)).toEqual(frames);

    const video = new Receiver();
    video.track.kind = "video";
    expect(streamsOf(video)).toBe(video.created);
  });

  it("whenTapped fires at once for a receiver that is already tapped, and can be cancelled", async () => {
    const Receiver = receiverClass();
    const tap = installAudioTap(win(Receiver), log)!;
    const receiver = new Receiver();
    let cancelled = 0;
    const cancel = tap.whenTapped(receiver, () => cancelled++);
    cancel();
    streamsOf(receiver);
    await Promise.resolve();
    expect(cancelled).toBe(0);
    let late = 0;
    tap.whenTapped(receiver, () => late++);
    expect(late).toBe(1);
    expect(tap.open(asReceiver(new Receiver()))).toBeNull(); // never requested by the page
  });

  it("keeps the page's own errors and cancellation", async () => {
    const Receiver = receiverClass();
    installAudioTap(win(Receiver), log);
    const receiver = new Receiver();
    const streams = streamsOf(receiver);
    expect(() => streamsOf(receiver)).toThrow("Encoded streams already created");
    await streams.readable.cancel("bye");
    await new Promise((resolve) => setTimeout(resolve, 0)); // the pipe passes the cancel on asynchronously
    expect(receiver.cancelled).toBe(true);
  });

  it("tap error passes frame and detaches after 3", async () => {
    const Receiver = receiverClass();
    const tap = installAudioTap(win(Receiver), log)!;
    const receiver = new Receiver();
    const streams = streamsOf(receiver);
    await Promise.resolve();
    const audio = tap.open(asReceiver(receiver))!;
    let calls = 0;
    let detached = 0;
    audio.onFrame = () => {
      calls++;
      throw new Error("tap bug");
    };
    audio.onDetach = () => detached++;
    const frames = [1, 2, 3, 4, 5, 6].map((seq) => frameOf(seq));
    for (const frame of frames) receiver.push(frame);
    const passed = await read(streams.readable, frames.length);
    passed.forEach((frame, i) => expect(frame).toBe(frames[i]));
    expect(calls).toBe(MAX_TAP_ERRORS);
    expect(MAX_TAP_ERRORS).toBe(3);
    expect(detached).toBe(1);
    expect(logs.filter((l) => String(l[0]).includes("detached"))).toHaveLength(1);
    expect(tap.open(asReceiver(receiver))).toBeNull();
    let fired = 0;
    tap.whenTapped(receiver, () => fired++);
    expect(fired).toBe(0);
  });

  it("only errors in a row detach: a sink that recovers keeps its receiver for the whole call", async () => {
    const Receiver = receiverClass();
    const tap = installAudioTap(win(Receiver), log)!;
    const receiver = new Receiver();
    const streams = streamsOf(receiver);
    await Promise.resolve();
    const audio = tap.open(asReceiver(receiver))!;
    let calls = 0;
    let detached = 0;
    audio.onFrame = () => {
      calls++;
      if (calls % 2 === 1) throw new Error("passing hiccup"); // every other frame, spread over the call
    };
    audio.onDetach = () => detached++;
    const frames = Array.from({ length: 4 * MAX_TAP_ERRORS }, (_, i) => frameOf(i + 1));
    for (const frame of frames) receiver.push(frame);
    await read(streams.readable, frames.length);
    expect(calls).toBe(frames.length);
    expect(detached).toBe(0);
  });

  it("every frame still reaches the page when onDetach or the logger throw", async () => {
    for (const thrower of ["onDetach", "log"] as const) {
      const Receiver = receiverClass();
      const throwingLog = (...args: unknown[]) => {
        logs.push(args);
        if (thrower === "log") throw new Error("logger broke");
      };
      const tap = installAudioTap(win(Receiver), throwingLog)!;
      const receiver = new Receiver();
      const streams = streamsOf(receiver);
      await Promise.resolve();
      const audio = tap.open(asReceiver(receiver))!;
      audio.onFrame = () => {
        throw new Error("tap bug");
      };
      if (thrower === "onDetach") {
        audio.onDetach = () => {
          throw new Error("lane bug");
        };
      }
      const frames = [1, 2, 3, 4, 5].map((seq) => frameOf(seq));
      for (const frame of frames) receiver.push(frame);
      const passed = await read(streams.readable, frames.length);
      passed.forEach((frame, i) => expect(frame).toBe(frames[i]));
    }
  });

  it("feeds activity per tapped frame, even when the frame cannot be decoded", async () => {
    const Receiver = receiverClass();
    const tap = installAudioTap(win(Receiver), log)!;
    const receiver = new Receiver();
    const streams = streamsOf(receiver);
    await Promise.resolve();
    const audio = tap.open(asReceiver(receiver))!;
    const seen: number[][] = [];
    audio.onFrame = (frame) => void seen.push(frame.contributingSources);
    const undecodable = new FakeFrame(new Uint8Array([1]).buffer, { contributingSources: [77], payloadType: 99, sequenceNumber: 1 });
    receiver.push(undecodable);
    receiver.push(frameOf(2, [88]));
    await read(streams.readable, 2);
    expect(seen).toEqual([[77], [88]]);
    expect(FakeAudioDecoder.decoded).toBe(1);
  });

  it("a second open closes the decoder it replaces", async () => {
    const Receiver = receiverClass();
    const tap = installAudioTap(win(Receiver), log)!;
    const receiver = new Receiver();
    const streams = streamsOf(receiver);
    await Promise.resolve();
    const first = tap.open(asReceiver(receiver))!;
    receiver.push(frameOf(1)); // gets the first decoder going
    await read(streams.readable, 1);
    const second = tap.open(asReceiver(receiver))!;
    expect(second).not.toBe(first);
    expect((first.track as unknown as FakeGenerator).stopped).toBe(true);
    expect(FakeAudioDecoder.instances[0]!.state).toBe("closed");
    expect((second.track as unknown as FakeGenerator).stopped).toBe(false);
  });

  it("returns the page's streams untouched when the tap itself cannot be built", () => {
    const Receiver = receiverClass();
    const Broken = class {
      constructor() {
        throw new Error("no streams here");
      }
    } as unknown as typeof TransformStream;
    installAudioTap(win(Receiver, { TransformStream: Broken }), log);
    const receiver = new Receiver();
    expect(streamsOf(receiver)).toBe(receiver.created);
    expect(logs).toHaveLength(1);
  });

  it("no tap without AudioDecoder or generator", () => {
    for (const missing of ["AudioDecoder", "MediaStreamTrackGenerator"] as const) {
      logs = [];
      const Receiver = receiverClass();
      expect(installAudioTap(win(Receiver, { [missing]: undefined }), log)).toBeNull();
      const a = new Receiver();
      const b = new Receiver();
      expect(streamsOf(a)).toBe(a.created); // the page's own streams, as they are
      expect(streamsOf(b)).toBe(b.created);
      // observable: once per receiver whose encoded audio the page took
      expect(logs.filter((l) => String(l[0]).includes("cannot decode"))).toHaveLength(2);
    }
  });

  it("does nothing on a browser without encoded streams or script transforms", () => {
    const Receiver = receiverClass();
    const proto = Receiver.prototype as unknown as Record<string, unknown>;
    delete proto.createEncodedStreams;
    expect(installAudioTap(win(Receiver), log)).toBeNull();
    expect(Object.getOwnPropertySymbols(proto)).toEqual([]);
    expect(installAudioTap({}, log)).toBeNull();
  });

  it("leaves a Firefox-like receiver alone: script transforms but no encoded streams, no generator", () => {
    const Receiver = receiverClass();
    const proto = Receiver.prototype as unknown as Record<string, unknown>;
    delete proto.createEncodedStreams;
    const descriptor = { configurable: true, enumerable: true, get: () => null, set: () => undefined };
    Object.defineProperty(proto, "transform", descriptor);
    for (const overrides of [{ RTCRtpScriptTransform: class {} }, { RTCRtpScriptTransform: class {}, MediaStreamTrackGenerator: undefined }]) {
      expect(installAudioTap(win(Receiver, overrides), log)).toBeNull();
      expect(Object.getOwnPropertyDescriptor(proto, "transform")).toEqual(descriptor);
    }
  });

  it("does not patch the transform setter where there is no tap", () => {
    const Receiver = receiverClass();
    const descriptor = { configurable: true, enumerable: true, get: () => null, set: () => undefined };
    Object.defineProperty(Receiver.prototype, "transform", descriptor);
    expect(installAudioTap(win(Receiver, { RTCRtpScriptTransform: class {}, AudioDecoder: undefined }), log)).toBeNull();
    expect(Object.getOwnPropertyDescriptor(Receiver.prototype, "transform")).toEqual(descriptor);
  });

  it("is installed once per window, however often the page script runs", () => {
    const Receiver = receiverClass();
    const first = installAudioTap(win(Receiver), log);
    const wrapped = (Receiver.prototype as unknown as { createEncodedStreams: unknown }).createEncodedStreams;
    expect(installAudioTap(win(Receiver), log)).toBe(first);
    expect((Receiver.prototype as unknown as { createEncodedStreams: unknown }).createEncodedStreams).toBe(wrapped);
  });

  it("says once per receiver that a script transform hides its frames, and sets it as asked", () => {
    const Receiver = receiverClass();
    const stored = new WeakMap<object, unknown>();
    Object.defineProperty(Receiver.prototype, "transform", {
      configurable: true,
      get(this: object) {
        return stored.get(this) ?? null;
      },
      set(this: object, value: unknown) {
        stored.set(this, value);
      },
    });
    installAudioTap(win(Receiver, { RTCRtpScriptTransform: class {} }), log);
    const receiver = new Receiver() as Receiver & { transform: unknown };
    const transform = { worker: true };
    receiver.transform = transform;
    receiver.transform = transform;
    expect(receiver.transform).toBe(transform);
    expect(logs.filter((l) => String(l[0]).includes("RTCRtpScriptTransform"))).toHaveLength(1);
    receiver.transform = null; // removing it says nothing
    expect(logs).toHaveLength(1);
  });
});
