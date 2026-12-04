/** Fakes for the Meet adapter. The neutral ones (peer connections, tracks, context) live in `../fakes`. */
import { Emitter, FakeTrack } from "../fakes";

export { Emitter, FakeTrack, FakeReceiver, FakeChannel, FakePC, FakeWebSocket, fakeCtx, type CtxCall } from "../fakes";
import type { MeetEnv } from "../../src/page/adapters/meet";
import type { AudioTap, TapFrame, TappedAudio } from "../../src/page/tap";

/** The window side of the adapter: location, title, fetch, XHR, timers on vitest's fake clock. */
export function fakeEnv(overrides: Partial<MeetEnv["win"]> = {}) {
  const win = new Emitter() as Emitter & MeetEnv["win"];
  Object.assign(win, {
    location: { hostname: "meet.google.com", pathname: "/abc-defg-hij", href: "https://meet.google.com/abc-defg-hij" },
    document: { title: "Meet – Weekly sync", querySelectorAll: () => [] },
    performance: { timeOrigin: 1_796_292_900_000, now: () => Date.now() - 1_796_292_900_000 },
    ...overrides,
  });
  const logs: unknown[][] = [];
  const env: MeetEnv = { win, log: (...args) => void logs.push(args) };
  return { env, win, logs };
}

/** A source decoded from tapped frames, as the core's audio tap hands it out. */
export class FakeTapped {
  track: FakeTrack;
  onFrame: ((frame: TapFrame) => void) | null = null;
  onDetach: (() => void) | null = null;
  closed = false;
  constructor(id: string) {
    this.track = new FakeTrack(id);
  }
  close(): void {
    this.closed = true;
  }
  /** A frame reached the decoder with these contributing sources. */
  frame(csrcs: number[]): void {
    this.onFrame?.({ data: new ArrayBuffer(0), contributingSources: csrcs });
  }
}

/** The core's encoded-frame tap: the test says when the page takes a receiver's encoded audio. */
export class FakeTap implements AudioTap {
  private readonly tapped = new Set<object>();
  private readonly waiters = new Map<object, Set<() => void>>();
  readonly opened: FakeTapped[] = [];
  /** open() fails (the decoder cannot be built). */
  failOpen = false;
  whenTapped(receiver: object, callback: () => void): () => void {
    if (this.tapped.has(receiver)) {
      callback();
      return () => undefined;
    }
    let set = this.waiters.get(receiver);
    if (!set) this.waiters.set(receiver, (set = new Set()));
    set.add(callback);
    return () => void set.delete(callback);
  }
  open(receiver: object): TappedAudio | null {
    if (!this.tapped.has(receiver) || this.failOpen) return null;
    const tapped = new FakeTapped(`decoded-${this.opened.length}`);
    this.opened.push(tapped);
    return tapped as unknown as TappedAudio;
  }
  /** The page called createEncodedStreams() on this receiver. */
  tap(receiver: object): void {
    this.tapped.add(receiver);
    const set = this.waiters.get(receiver);
    this.waiters.delete(receiver);
    for (const callback of set ?? []) callback();
  }
  waiting(receiver: object): number {
    return this.waiters.get(receiver)?.size ?? 0;
  }
}
