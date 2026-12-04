import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { base64ToBytes } from "../src/shared/messages";
import {
  BITS_PER_SECOND,
  CHUNK_MS,
  CONTEXT_WAIT_MS,
  MIME_TYPE,
  STOP_TIMEOUT_MS,
  createRecorders,
  type RecorderEnv,
  type RecordingEnd,
} from "../src/page/recorder";

const blobOf = (bytes: number[]) => ({ size: bytes.length, arrayBuffer: async () => new Uint8Array(bytes).buffer }) as unknown as Blob;

class FakeNode {
  disconnected = false;
  stream = { id: "dest" };
  input: unknown;
  connected: unknown = null;
  connect(to: unknown) {
    this.connected = to;
  }
  disconnect() {
    this.disconnected = true;
  }
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  /** Constructor options that make the browser refuse (the device runs at another rate). */
  static refuseSampleRate = false;
  static sourceThrowsAt48k = false;
  state = "suspended";
  closed = false;
  sources: FakeNode[] = [];
  destinations: FakeNode[] = [];
  resumes = 0;
  /** When false the context stays suspended however often it is asked to resume (no user gesture yet). */
  static resumes = true;
  static sourceAlwaysThrows = false;
  private listeners = new Set<() => void>();
  constructor(public options?: { sampleRate?: number }) {
    if (options?.sampleRate && FakeAudioContext.refuseSampleRate) throw new DOMException("rate", "NotSupportedError");
    FakeAudioContext.instances.push(this);
  }
  resume() {
    this.resumes++;
    if (FakeAudioContext.resumes) this.setState("running");
    return Promise.resolve();
  }
  setState(state: string) {
    this.state = state;
    for (const listener of [...this.listeners]) listener();
  }
  addEventListener(_type: string, listener: () => void) {
    this.listeners.add(listener);
  }
  removeEventListener(_type: string, listener: () => void) {
    this.listeners.delete(listener);
  }
  close() {
    this.closed = true;
    this.state = "closed";
    return Promise.resolve();
  }
  createMediaStreamSource(stream: unknown) {
    if (FakeAudioContext.sourceAlwaysThrows) throw new Error("really broken");
    if (FakeAudioContext.sourceThrowsAt48k && this.options?.sampleRate) throw new DOMException("mismatch", "NotSupportedError");
    const node = new FakeNode();
    node.input = stream;
    this.sources.push(node);
    return node;
  }
  createMediaStreamDestination() {
    const node = new FakeNode();
    this.destinations.push(node);
    return node;
  }
}

class FakeMediaRecorder {
  static instances: FakeMediaRecorder[] = [];
  static throwOnConstruct = false;
  static throwOnStart = false;
  /** Some browsers never fire `start` (seen on a recorder that could not get going). */
  static silentStart = false;
  state = "inactive";
  startedWith: number | undefined;
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onstart: (() => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  constructor(
    public stream: unknown,
    public options: { mimeType: string; audioBitsPerSecond: number },
  ) {
    if (FakeMediaRecorder.throwOnConstruct) throw new Error("NotSupportedError");
    FakeMediaRecorder.instances.push(this);
  }
  start(timeslice: number) {
    if (FakeMediaRecorder.throwOnStart) throw new Error("start failed");
    this.state = "recording";
    this.startedWith = timeslice;
    if (!FakeMediaRecorder.silentStart) queueMicrotask(() => this.onstart?.()); // the browser fires `start` a little later
  }
  stop() {
    this.state = "inactive";
    this.ondataavailable?.({ data: blobOf([9, 9]) }); // the browser flushes the rest before `stop`
    this.onstop?.();
  }
  emit(bytes: number[]) {
    this.ondataavailable?.({ data: blobOf(bytes) });
  }
}

class FakeMediaStream {
  constructor(public tracks: unknown[]) {}
}

class FakeTrack {
  listeners = new Map<string, () => void>();
  id = "t";
  addEventListener(type: string, listener: () => void) {
    this.listeners.set(type, listener);
  }
  removeEventListener(type: string) {
    this.listeners.delete(type);
  }
  end() {
    this.listeners.get("ended")?.();
  }
}

let gestures: Map<string, () => void>;
const env = (): RecorderEnv => ({
  AudioContext: FakeAudioContext as unknown as typeof AudioContext,
  MediaRecorder: FakeMediaRecorder as unknown as typeof MediaRecorder,
  MediaStream: FakeMediaStream as unknown as typeof MediaStream,
  addEventListener: (type, listener) => void gestures.set(type, listener),
});

beforeEach(() => {
  vi.useFakeTimers({ now: 5000 });
  gestures = new Map();
  FakeAudioContext.instances = [];
  FakeAudioContext.refuseSampleRate = false;
  FakeAudioContext.sourceThrowsAt48k = false;
  FakeAudioContext.sourceAlwaysThrows = false;
  FakeAudioContext.resumes = true;
  FakeMediaRecorder.instances = [];
  FakeMediaRecorder.throwOnConstruct = false;
  FakeMediaRecorder.throwOnStart = false;
});
afterEach(() => vi.useRealTimers());

const newTrack = () => new FakeTrack() as unknown as MediaStreamTrack;
const flush = () => vi.advanceTimersByTimeAsync(0);

describe("recorders", () => {
  it("records each track through one shared 48 kHz context: Opus 32 kbps, 2 s chunks", () => {
    const recorders = createRecorders(env());
    const track = newTrack();
    recorders.start(track, () => undefined);
    recorders.start(newTrack(), () => undefined);
    expect(FakeAudioContext.instances).toHaveLength(1);
    expect(FakeAudioContext.instances[0]!.options).toEqual({ sampleRate: 48000 });
    expect(FakeMediaRecorder.instances).toHaveLength(2);
    for (const recorder of FakeMediaRecorder.instances) {
      expect(recorder.options).toEqual({ mimeType: "audio/webm;codecs=opus", audioBitsPerSecond: 32000 });
      expect(recorder.startedWith).toBe(2000);
      expect(recorder.stream).toEqual({ id: "dest" });
    }
    expect([MIME_TYPE, BITS_PER_SECOND, CHUNK_MS]).toEqual(["audio/webm;codecs=opus", 32000, 2000]);
    const ctx = FakeAudioContext.instances[0]!;
    expect(ctx.sources[0]!.connected).toBe(ctx.destinations[0]);
    expect((ctx.sources[0]!.input as FakeMediaStream).tracks).toEqual([track]);
  });

  it("resumes a suspended context on user gestures", () => {
    const recorders = createRecorders(env());
    recorders.start(newTrack(), () => undefined);
    const ctx = FakeAudioContext.instances[0]!;
    expect([...gestures.keys()].sort()).toEqual(["click", "keydown", "pointerdown"]);
    ctx.state = "suspended";
    const before = ctx.resumes;
    gestures.get("click")!();
    expect(ctx.resumes).toBe(before + 1);
    gestures.get("click")!(); // running now: nothing to do
    expect(ctx.resumes).toBe(before + 1);
  });

  it("hands over base64 chunks with seq from 0 and the time of dataavailable, in order", async () => {
    const chunks: { seq: number; t: number; data: string }[] = [];
    createRecorders(env()).start(newTrack(), (c) => chunks.push(c));
    const recorder = FakeMediaRecorder.instances[0]!;
    recorder.emit([1, 2, 3]);
    vi.setSystemTime(7000);
    recorder.emit([]); // an empty blob is not a chunk and takes no seq
    recorder.emit([4, 5]);
    await flush();
    expect(chunks.map((c) => [c.seq, c.t])).toEqual([[0, 5000], [1, 7000]]);
    expect([...base64ToBytes(chunks[0]!.data)]).toEqual([1, 2, 3]);
    expect([...base64ToBytes(chunks[1]!.data)]).toEqual([4, 5]);
  });

  it("stop resolves after the last chunk was handed over, and is idempotent", async () => {
    const chunks: number[][] = [];
    const recording = createRecorders(env()).start(newTrack(), (c) => chunks.push([...base64ToBytes(c.data)]));
    await recording.stop();
    expect(chunks).toEqual([[9, 9]]);
    expect(FakeAudioContext.instances[0]!.sources[0]!.disconnected).toBe(true);
    await recording.stop();
    expect(chunks).toHaveLength(1);
  });

  it("stop does not hang when the browser never reports `stop`", async () => {
    const recording = createRecorders(env()).start(newTrack(), () => undefined);
    FakeMediaRecorder.instances[0]!.stop = function (this: FakeMediaRecorder) {
      this.state = "inactive";
    };
    const done = vi.fn();
    void recording.stop().then(done);
    await vi.advanceTimersByTimeAsync(STOP_TIMEOUT_MS + 100);
    expect(done).toHaveBeenCalled();
  });
});

describe("recorder start time", () => {
  it("is taken when the recorder reports its start with the context running", async () => {
    const recording = createRecorders(env()).start(newTrack(), () => undefined);
    vi.setSystemTime(5400); // the `start` event comes a moment after start()
    await expect(recording.started).resolves.toEqual({ at: 5400, running: true });
  });

  it("waits for a suspended context to run, and takes the time when it does", async () => {
    FakeAudioContext.resumes = false;
    const recording = createRecorders(env()).start(newTrack(), () => undefined);
    const info = vi.fn();
    void recording.started.then(info);
    await flush();
    expect(info).not.toHaveBeenCalled();
    vi.setSystemTime(9000);
    FakeAudioContext.instances[0]!.setState("running"); // the user clicked
    await flush();
    expect(info).toHaveBeenCalledWith({ at: 9000, running: true });
  });

  it("gives up waiting for a context that stays suspended and says so", async () => {
    FakeAudioContext.resumes = false;
    const recording = createRecorders(env()).start(newTrack(), () => undefined);
    const info = vi.fn();
    void recording.started.then(info);
    await vi.advanceTimersByTimeAsync(CONTEXT_WAIT_MS + 10);
    expect(info).toHaveBeenCalledWith({ at: 5000 + CONTEXT_WAIT_MS, running: false });
  });

  it("settles after the wait even when the recorder never fires start", async () => {
    FakeMediaRecorder.silentStart = true;
    try {
      const recording = createRecorders(env()).start(newTrack(), () => undefined);
      const info = vi.fn();
      void recording.started.then(info);
      await vi.advanceTimersByTimeAsync(CONTEXT_WAIT_MS - 10);
      expect(info).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(20);
      expect(info).toHaveBeenCalledWith({ at: 5000 + CONTEXT_WAIT_MS, running: false });
    } finally {
      FakeMediaRecorder.silentStart = false;
    }
  });

  it("is settled by stop() too, so nobody waits forever", async () => {
    FakeAudioContext.resumes = false;
    const recording = createRecorders(env()).start(newTrack(), () => undefined);
    await recording.stop();
    await expect(recording.started).resolves.toMatchObject({ running: false });
  });
});

describe("audio context rate", () => {
  it("falls back to the default rate when the browser refuses 48 kHz (a 44.1 kHz device in Firefox)", () => {
    FakeAudioContext.refuseSampleRate = true;
    const log = vi.fn();
    const recorders = createRecorders(env(), Date.now, log);
    expect(() => recorders.start(newTrack(), () => undefined)).not.toThrow();
    expect(FakeAudioContext.instances).toHaveLength(1);
    expect(FakeAudioContext.instances[0]!.options).toBeUndefined();
    expect(FakeMediaRecorder.instances).toHaveLength(1);
    // the next track goes straight to the default-rate context, no second attempt at 48 kHz
    recorders.start(newTrack(), () => undefined);
    expect(FakeAudioContext.instances).toHaveLength(1);
    expect(FakeMediaRecorder.instances).toHaveLength(2);
    expect(log).toHaveBeenCalled();
  });

  it("falls back when createMediaStreamSource throws on the 48 kHz context", () => {
    FakeAudioContext.sourceThrowsAt48k = true;
    const recorders = createRecorders(env());
    recorders.start(newTrack(), () => undefined);
    expect(FakeAudioContext.instances.map((c) => c.options?.sampleRate)).toEqual([48000, undefined]);
    expect(FakeAudioContext.instances[0]!.closed).toBe(true); // nothing recorded on it: not kept
    expect(FakeAudioContext.instances[1]!.sources).toHaveLength(1);
    recorders.start(newTrack(), () => undefined);
    expect(FakeAudioContext.instances).toHaveLength(2);
  });

  it("does not loop: a failure at the default rate is the caller's problem", () => {
    FakeAudioContext.sourceAlwaysThrows = true;
    expect(() => createRecorders(env()).start(newTrack(), () => undefined)).toThrow("really broken");
  });
});

describe("cleanup", () => {
  it.each([
    ["the MediaRecorder constructor", "throwOnConstruct"],
    ["MediaRecorder.start", "throwOnStart"],
  ] as const)("disconnects the source and releases the context when %s throws", (_name, flag) => {
    FakeMediaRecorder[flag] = true;
    expect(() => createRecorders(env()).start(newTrack(), () => undefined)).toThrow();
    const ctx = FakeAudioContext.instances[0]!;
    expect(ctx.sources[0]!.disconnected).toBe(true);
    expect(ctx.closed).toBe(true);
  });

  it("a recorder error is reported once as an end and the recording is cleaned up", async () => {
    const ends: RecordingEnd[] = [];
    createRecorders(env()).start(newTrack(), () => undefined, (reason) => ends.push(reason));
    const recorder = FakeMediaRecorder.instances[0]!;
    recorder.onerror?.({ error: new Error("encoder") });
    recorder.onerror?.({ error: new Error("again") });
    await flush();
    expect(ends).toEqual(["error"]);
    expect(FakeAudioContext.instances[0]!.sources[0]!.disconnected).toBe(true);
  });

  it("an ended track ends its recording, with the last chunk", async () => {
    const ends: RecordingEnd[] = [];
    const chunks: unknown[] = [];
    const track = new FakeTrack();
    createRecorders(env()).start(track as unknown as MediaStreamTrack, (c) => chunks.push(c), (reason) => ends.push(reason));
    track.end();
    await flush();
    expect(ends).toEqual(["track_ended"]);
    expect(chunks).toHaveLength(1);
    expect(FakeMediaRecorder.instances[0]!.state).toBe("inactive");
    expect(track.listeners.size).toBe(0); // no leftover listener
  });

  it("an explicit stop does not report an end", async () => {
    const ends: RecordingEnd[] = [];
    const recording = createRecorders(env()).start(newTrack(), () => undefined, (reason) => ends.push(reason));
    await recording.stop();
    expect(ends).toEqual([]);
  });

  it("closes the audio context when the last recording stops, and opens a new one for the next", async () => {
    const recorders = createRecorders(env());
    const a = recorders.start(newTrack(), () => undefined);
    const b = recorders.start(newTrack(), () => undefined);
    await a.stop();
    expect(FakeAudioContext.instances[0]!.closed).toBe(false);
    await b.stop();
    expect(FakeAudioContext.instances[0]!.closed).toBe(true);
    recorders.start(newTrack(), () => undefined);
    expect(FakeAudioContext.instances).toHaveLength(2);
    expect(FakeAudioContext.instances[1]!.closed).toBe(false);
  });
});

describe("live sink", () => {
  class FakeAudio {
    static instances: FakeAudio[] = [];
    static refusePlay = false;
    muted = false;
    srcObject: unknown = null;
    plays = 0;
    paused = false;
    constructor() {
      FakeAudio.instances.push(this);
    }
    play() {
      this.plays++;
      return FakeAudio.refusePlay ? Promise.reject(new DOMException("autoplay", "NotAllowedError")) : Promise.resolve();
    }
    pause() {
      this.paused = true;
    }
  }
  const withAudio = (): RecorderEnv => ({ ...env(), Audio: FakeAudio as unknown as typeof Audio });
  beforeEach(() => {
    FakeAudio.instances = [];
    FakeAudio.refusePlay = false;
  });

  it("muted sink attached per track and removed on stop", async () => {
    const recorders = createRecorders(withAudio());
    const a = newTrack();
    const b = newTrack();
    const first = recorders.start(a, () => undefined);
    recorders.start(b, () => undefined);
    expect(FakeAudio.instances).toHaveLength(2);
    const ctx = FakeAudioContext.instances[0]!;
    FakeAudio.instances.forEach((sink, i) => {
      expect(sink.muted).toBe(true);
      expect(sink.plays).toBe(1);
      expect(sink.srcObject).toBe(ctx.sources[i]!.input); // the same stream the recorder reads
      expect((sink.srcObject as FakeMediaStream).tracks).toEqual([[a, b][i]]);
    });
    await first.stop();
    expect(FakeAudio.instances[0]!.paused).toBe(true);
    expect(FakeAudio.instances[0]!.srcObject).toBeNull();
    expect(FakeAudio.instances[1]!.paused).toBe(false);
  });

  it("a sink that cannot be created leaves nothing behind", () => {
    const Broken = class {
      constructor() {
        throw new Error("no audio element");
      }
    } as unknown as typeof Audio;
    expect(() => createRecorders({ ...env(), Audio: Broken }).start(newTrack(), () => undefined)).toThrow("no audio element");
    const ctx = FakeAudioContext.instances[0]!;
    expect(ctx.sources[0]!.disconnected).toBe(true);
    expect(ctx.closed).toBe(true);
  });

  it("a sink that may not play is logged; the recording goes on", async () => {
    FakeAudio.refusePlay = true;
    const log = vi.fn();
    const chunks: unknown[] = [];
    createRecorders(withAudio(), Date.now, log).start(newTrack(), (c) => chunks.push(c));
    await flush();
    expect(log).toHaveBeenCalledWith("audio sink did not start", expect.any(DOMException));
    FakeMediaRecorder.instances[0]!.emit([1]);
    await flush();
    expect(chunks).toHaveLength(1);
  });
});
