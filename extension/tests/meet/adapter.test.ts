import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DOM_POLL_MS, LEFT_QUIET_MS, NO_MEDIA_MS, createMeetAdapter } from "../../src/page/adapters/meet";
import { TAP_WAIT_MS } from "../../src/page/adapters/meet/lanes";
import { adapters } from "../../src/page/main";
import { Core } from "../../src/page/core";
import { Relay } from "../../src/content/relay";
import { FakeRecorders, FakeRuntime, FakeWindow } from "../page-helpers";
import { SPACE, collectionsMessage, syncResponse } from "./encode";
import { FakePC, FakeReceiver, FakeTap, FakeTrack, fakeCtx, fakeEnv } from "./fakes";

const T0 = 1_796_292_930_000;
const SYNC_URL = "https://meet.google.com/$rpc/google.rtc.meetings.v1.MeetingSpaceService/SyncMeetingSpaceCollections";

// setImmediate stays real: inflating a payload (DecompressionStream) runs on Node's own I/O turns.
beforeEach(() => {
  vi.useFakeTimers({ now: T0, toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

function rig(overrides: Parameters<typeof fakeEnv>[0] = {}, audioTap?: FakeTap) {
  const nowRef = {
    get t() {
      return Date.now();
    },
  };
  const { env, win, logs } = fakeEnv(overrides);
  const fake = fakeCtx(nowRef);
  if (audioTap) fake.ctx.audioTap = audioTap;
  const adapter = createMeetAdapter(env);
  adapter.attach(fake.ctx);
  // Waits for the adapter's own async work (inflating, body reads) by its promise, not by a guessed
  // number of event-loop turns: DecompressionStream timing differs between machines.
  const tick = async (ms: number) => {
    await adapter.idle!();
    await vi.advanceTimersByTimeAsync(ms);
    await adapter.idle!();
  };
  const records = () => fake.calls.filter((c) => c.op === "record").map((c) => `${c.kind}:${c.stream}`);
  const stops = () => fake.calls.filter((c) => c.op === "stop").map((c) => c.stream);
  return { ...fake, env, win, logs, adapter, tick, records, stops };
}

const gz = (bytes: Uint8Array) => {
  const out = gzipSync(bytes);
  return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
};

describe("meet adapter: matching and registration", () => {
  it("matches meet.google.com only", () => {
    const adapter = createMeetAdapter(fakeEnv().env);
    expect(adapter.platform).toBe("meet");
    expect(adapter.matches({ hostname: "meet.google.com" } as Location)).toBe(true);
    expect(adapter.matches({ hostname: "evil-meet.google.com.example" } as Location)).toBe(false);
    expect(adapter.matches({ hostname: "zoom.us" } as Location)).toBe(false);
  });

  it("is registered in the page entry", () => {
    expect(adapters.map((a) => a.platform)).toEqual(["meet", "telemost", "discord", "zoom"]);
    expect(adapters[0]!.matches({ hostname: "meet.google.com" } as Location)).toBe(true);
  });
});

describe("meet adapter: session and lanes", () => {
  it("starts the session when the first remote audio track appears", async () => {
    const r = rig();
    const pc = r.newPC();
    pc.addRemoteTrack("video-1", "1", "video");
    expect(r.calls).toEqual([]);
    pc.addRemoteTrack("audio-1", "3");
    expect(r.calls[0]).toEqual({ op: "start", meta: { meeting_code: "abc-defg-hij", title: "Weekly sync" } });
    expect(r.records()).toEqual(["lane:lane0"]);
    expect(r.ofType("raw").filter((e) => e.kind === "meet.lane")).toEqual([
      { type: "raw", t: T0, kind: "meet.lane", data: { stream: "lane0", mid: "3", track: "audio-1" } },
    ]);
  });

  it("names lanes lane0, lane1, …; a new receiver after renegotiation gets the next index, never a used one", async () => {
    const r = rig();
    const pc = r.newPC();
    pc.addRemoteTrack("a1", "3");
    pc.addRemoteTrack("a2", "4");
    pc.dispatch("track", { track: r.calls[1]!.track, receiver: {}, transceiver: { mid: "3" } }); // the same track again
    expect(r.records()).toEqual(["lane:lane0", "lane:lane1"]);
    (r.calls[1]!.track as FakeTrack).end();
    expect(r.stops()).toEqual(["lane0"]);
    // ICE restart: a new peer connection and new receivers
    const pc2 = r.newPC();
    pc2.addRemoteTrack("a3", "3");
    expect(r.records()).toEqual(["lane:lane0", "lane:lane1", "lane:lane2"]);
    expect(r.calls.filter((c) => c.op === "start")).toHaveLength(1);
  });

  it("records the outgoing mic, polled every second; a replaced mic is a new stream", async () => {
    const r = rig();
    const pc = r.newPC();
    const mic = new FakeTrack("mic-1");
    pc.senders.push({ track: null }, { track: new FakeTrack("cam", "video") });
    await r.tick(1000);
    pc.senders[0]!.track = mic;
    await r.tick(1000);
    expect(r.records()).toEqual([]); // no session yet: nothing is recorded
    pc.addRemoteTrack("a1", "3");
    await r.tick(1000);
    expect(r.records()).toEqual(["lane:lane0", "mic:mic"]);
    await r.tick(3000);
    expect(r.records()).toEqual(["lane:lane0", "mic:mic"]); // the same track: nothing new
    pc.senders[0]!.track = new FakeTrack("mic-2"); // the user picked another microphone
    await r.tick(1000);
    expect(r.stops()).toEqual(["mic"]);
    expect(r.records()).toEqual(["lane:lane0", "mic:mic", "mic:mic2"]);
    pc.senders[0]!.track = new FakeTrack("mic-3");
    await r.tick(1000);
    expect(r.stops()).toEqual(["mic", "mic2"]);
    expect(r.records()).toEqual(["lane:lane0", "mic:mic", "mic:mic2", "mic:mic3"]);
  });

  it("a mic no sender carries any more is stopped; when it comes back it is a new stream", async () => {
    const r = rig();
    const pc = r.newPC();
    pc.addRemoteTrack("a1", "3");
    const mic = new FakeTrack("mic-1");
    pc.senders.push({ track: mic });
    await r.tick(1000);
    expect(r.records()).toEqual(["lane:lane0", "mic:mic"]);
    pc.senders[0]!.track = null; // Meet detached the microphone
    await r.tick(1000);
    expect(r.stops()).toEqual(["mic"]);
    await r.tick(2000);
    expect(r.stops()).toEqual(["mic"]); // stopped once
    pc.senders[0]!.track = mic; // re-attached
    await r.tick(1000);
    expect(r.records()).toEqual(["lane:lane0", "mic:mic", "mic:mic2"]);
    mic.end(); // the track itself ended
    await r.tick(1000);
    expect(r.stops()).toEqual(["mic", "mic2"]);
  });

  it("an ended or muted-away mic track is not recorded", async () => {
    const r = rig();
    const pc = r.newPC();
    pc.addRemoteTrack("a1", "3");
    const mic = new FakeTrack("mic-1");
    mic.readyState = "ended";
    pc.senders.push({ track: mic });
    await r.tick(2000);
    expect(r.records()).toEqual(["lane:lane0"]);
  });
});

describe("meet adapter: activity", () => {
  it("polls the CSRCs every 40 ms and emits only changes", async () => {
    const r = rig();
    const pc = r.newPC();
    const rx0 = pc.addRemoteTrack("a1", "3");
    pc.addRemoteTrack("a2", "4");
    const perf = () => Date.now() - 1_796_292_900_000;
    await r.tick(200);
    expect(r.ofType("activity")).toEqual([]);
    rx0.csrcs = [{ source: 2_744_197_215, timestamp: perf() }, { source: 42, timestamp: perf() }];
    await r.tick(40);
    expect(r.ofType("activity")).toEqual([
      { type: "activity", t: Date.now(), changes: [{ stream: "lane0", sources: ["42", "2744197215"] }] },
    ]);
    rx0.csrcs = rx0.csrcs.map((c) => ({ ...c, timestamp: perf() + 100 }));
    await r.tick(200);
    expect(r.ofType("activity")).toHaveLength(1);
    await r.tick(400);
    expect(r.ofType("activity").at(-1)).toMatchObject({ changes: [{ stream: "lane0", sources: [] }] });
    expect(r.ofType("activity")).toHaveLength(2);
  });

  it("ages Firefox stamps on the performance clock even when it lags the wall clock; t is the wall clock", async () => {
    // performance.now() paused for an hour while the laptop slept: Date.now() is far ahead of
    // timeOrigin + performance.now(), the timeline Firefox stamps CSRCs on.
    const origin = T0 - 4_000_000;
    const performance = { timeOrigin: origin, now: () => Date.now() - origin - 3_600_000 };
    const r = rig({ performance });
    const pc = r.newPC();
    const rx = pc.addRemoteTrack("a1", "3");
    rx.csrcs = [{ source: 5, timestamp: origin + performance.now() - 100 }];
    await r.tick(40);
    const activity = r.ofType("activity");
    expect(activity).toHaveLength(1);
    expect(activity[0]).toEqual({ type: "activity", t: Date.now(), changes: [{ stream: "lane0", sources: ["5"] }] });
  });

  it("an ended lane with someone audible closes with an empty set", async () => {
    const r = rig();
    const pc = r.newPC();
    const rx = pc.addRemoteTrack("a1", "3");
    rx.csrcs = [{ source: 5, timestamp: T0 + 10_000_000 }]; // Firefox epoch stamps, in the future: audible
    await r.tick(40);
    rx.track.end();
    expect(r.ofType("activity").at(-1)).toMatchObject({ changes: [{ stream: "lane0", sources: [] }] });
  });
});

describe("meet adapter: encoded-frame tap", () => {
  const perf = () => Date.now() - 1_796_292_900_000;

  it("records the decoded track of a lane whose encoded audio the page takes", async () => {
    const tap = new FakeTap();
    const r = rig({}, tap);
    const pc = r.newPC();
    const rx = pc.addRemoteTrack("a1", "3");
    expect(r.records()).toEqual([]); // waiting to see whether the page takes the encoded audio
    tap.tap(rx); // Meet calls createEncodedStreams() in its own track handler
    expect(r.records()).toEqual(["lane:lane0"]);
    expect(r.calls.find((c) => c.op === "record")!.track).toBe(tap.opened[0]!.track);
    expect(r.ofType("raw").filter((e) => e.kind === "meet.lane_source")).toEqual([
      { type: "raw", t: T0, kind: "meet.lane_source", data: { stream: "lane0", source: "tap" } },
    ]);
    await r.tick(TAP_WAIT_MS * 2);
    expect(r.records()).toEqual(["lane:lane0"]); // decided once

    // a receiver the page tapped before its track event is recorded at once
    const track = new FakeTrack("a2");
    const early = new FakeReceiver(track);
    tap.tap(early);
    pc.dispatch("track", { track, receiver: early, transceiver: { mid: "4" } });
    expect(r.records()).toEqual(["lane:lane0", "lane:lane1"]);
    expect(r.calls.filter((c) => c.op === "record")[1]!.track).toBe(tap.opened[1]!.track);
  });

  it("a receiver the page never taps keeps the track path", async () => {
    const tap = new FakeTap();
    const r = rig({}, tap);
    const pc = r.newPC();
    const rx = pc.addRemoteTrack("a1", "3");
    await r.tick(TAP_WAIT_MS - 10);
    expect(r.records()).toEqual([]);
    await r.tick(10);
    expect(r.records()).toEqual(["lane:lane0"]);
    expect(r.calls.find((c) => c.op === "record")!.track).toBe(rx.track);
    expect(r.ofType("raw").filter((e) => e.kind === "meet.lane_source").map((e) => e.data)).toEqual([{ stream: "lane0", source: "track" }]);
  });

  it("a late tap moves the lane to the decoded frames as a new stream, instead of recording silence", async () => {
    const tap = new FakeTap();
    const r = rig({}, tap);
    const pc = r.newPC();
    const rx = pc.addRemoteTrack("a1", "3");
    await r.tick(TAP_WAIT_MS);
    expect(r.records()).toEqual(["lane:lane0"]);
    tap.tap(rx); // Meet took the encoded audio only now: the receiver track goes silent
    expect(r.stops()).toEqual(["lane0"]);
    expect(r.records()).toEqual(["lane:lane0", "lane:lane0t"]);
    expect(r.calls.filter((c) => c.op === "record")[1]!.track).toBe(tap.opened[0]!.track);
    expect(r.ofType("raw").filter((e) => e.kind === "meet.lane_source").map((e) => e.data)).toEqual([
      { stream: "lane0", source: "track" },
      { stream: "lane0t", source: "tap", late: true, from: "lane0" },
    ]);
    tap.opened[0]!.frame([42]);
    await r.tick(40);
    expect(r.ofType("activity").at(-1)).toMatchObject({ changes: [{ stream: "lane0t", sources: ["42"] }] });
    rx.track.end();
    expect(r.stops()).toEqual(["lane0", "lane0t"]);
    expect(tap.opened[0]!.closed).toBe(true);
  });

  it("a tapped receiver whose decoder cannot be built records its track, without a misleading late-tap log", async () => {
    const tap = new FakeTap();
    tap.failOpen = true;
    const r = rig({}, tap);
    const pc = r.newPC();
    const rx = pc.addRemoteTrack("a1", "3");
    tap.tap(rx);
    expect(r.calls.find((c) => c.op === "record")!.track).toBe(rx.track);
    expect(r.ofType("raw").filter((e) => e.kind === "meet.lane_source").map((e) => e.data)).toEqual([{ stream: "lane0", source: "track" }]);
    expect(r.logs.filter((l) => String(l[0]).includes("after its recording started"))).toEqual([]);
  });

  it("activity from frame csrc", async () => {
    const tap = new FakeTap();
    const r = rig({}, tap);
    const pc = r.newPC();
    const rx = pc.addRemoteTrack("a1", "3");
    rx.csrcs = [{ source: 999, timestamp: perf() }]; // Chrome's own list is empty while Meet decodes; never used for a tapped lane
    tap.tap(rx);
    const decoded = tap.opened[0]!;
    decoded.frame([2_744_197_215, 42]);
    await r.tick(40);
    expect(r.ofType("activity")).toEqual([
      { type: "activity", t: Date.now(), changes: [{ stream: "lane0", sources: ["42", "2744197215"] }] },
    ]);
    for (let i = 0; i < 20; i++) {
      decoded.frame([42]); // the other speaker stopped; 42 keeps talking
      await r.tick(20);
    }
    expect(r.ofType("activity").map((e) => e.changes[0].sources)).toEqual([["42", "2744197215"], ["42"]]);
    await r.tick(400); // no more frames: silence after the 300 ms window
    expect(r.ofType("activity").map((e) => e.changes[0].sources)).toEqual([["42", "2744197215"], ["42"], []]);
  });

  it("a detached tap falls back to polling the receiver", async () => {
    const tap = new FakeTap();
    const r = rig({}, tap);
    const pc = r.newPC();
    const rx = pc.addRemoteTrack("a1", "3");
    tap.tap(rx);
    tap.opened[0]!.onDetach!();
    rx.csrcs = [{ source: 7, timestamp: perf() }];
    await r.tick(40);
    expect(r.ofType("activity").map((e) => e.changes[0].sources)).toEqual([["7"]]);
  });

  it("closes the decoded source when its lane ends or the call is over, and stops waiting", async () => {
    const tap = new FakeTap();
    const r = rig({}, tap);
    const pc = r.newPC();
    const rx0 = pc.addRemoteTrack("a1", "3");
    const rx1 = pc.addRemoteTrack("a2", "4");
    const rx2 = pc.addRemoteTrack("a3", "5");
    tap.tap(rx0);
    tap.tap(rx1);
    rx0.track.end();
    expect(r.stops()).toEqual(["lane0"]);
    expect(tap.opened.map((t) => t.closed)).toEqual([true, false]);
    rx2.track.end(); // still waiting: the wait is dropped, nothing is recorded for it
    expect(tap.waiting(rx2)).toBe(0);
    await r.tick(TAP_WAIT_MS);
    expect(r.records()).toEqual(["lane:lane0", "lane:lane1"]);
    pc.setState("closed");
    rx1.track.end();
    await r.tick(NO_MEDIA_MS + 1000);
    expect(r.calls.at(-1)).toMatchObject({ op: "end" });
    expect(tap.opened.map((t) => t.closed)).toEqual([true, true]);
  });

  it("a new session closes the decoded sources of the previous one", async () => {
    const tap = new FakeTap();
    const r = rig({}, tap);
    const pc = r.newPC();
    const rx = pc.addRemoteTrack("a1", "3");
    tap.tap(rx);
    r.win.dispatch("pagehide");
    expect(tap.opened[0]!.closed).toBe(true);
  });
});

describe("meet adapter: directory", () => {
  it("keeps what it learnt before the call and sends it with the session, then the raw payloads", async () => {
    const r = rig();
    const pc = r.newPC();
    const channel = pc.remoteChannel("collections");
    channel.dispatch("message", {
      data: gz(collectionsMessage([{ source: "2406375204", device: `${SPACE}/1` }], [{ device: `${SPACE}/1`, name: "Alice Example" }])),
    });
    await r.tick(0);
    expect(r.events).toEqual([]); // no session: nothing is emitted
    pc.addRemoteTrack("a1", "3");
    expect(r.events.map((e) => e.type)).toEqual(["session_start", "directory", "raw", "raw"]);
    expect(r.ofType("directory")[0]!.entries).toEqual([
      { participant: `${SPACE}/1`, name: "Alice Example", sources: ["2406375204"] },
    ]);
    expect(r.ofType("raw").map((e) => e.kind)).toEqual(["meet.collections", "meet.lane"]);
    expect(r.ofType("raw")[0]!.data).toMatchObject({ inflated: true });
  });

  it("collections messages during the call give directory upserts and raw events", async () => {
    const r = rig();
    const pc = r.newPC();
    pc.addRemoteTrack("a1", "3");
    const channel = pc.remoteChannel("collections");
    channel.dispatch("message", { data: gz(collectionsMessage([{ source: "7", device: `${SPACE}/7` }])) });
    await r.tick(0);
    expect(r.ofType("directory").at(-1)!.entries).toEqual([{ participant: `${SPACE}/7`, sources: ["7"] }]);
    channel.dispatch("message", { data: new Blob([gz(collectionsMessage([{ source: "7", device: `${SPACE}/7` }]))]) });
    await r.tick(0);
    expect(r.ofType("directory")).toHaveLength(1); // nothing changed: no new directory event
    expect(r.ofType("raw").filter((e) => e.kind === "meet.collections")).toHaveLength(2);
  });

  it("hooks the collections channel Meet creates itself; other channels are left alone", async () => {
    const r = rig();
    const pc = r.newPC();
    pc.addRemoteTrack("a1", "3");
    const other = pc.createDataChannel("reactions");
    other.dispatch("message", { data: gz(collectionsMessage([{ source: "8", device: `${SPACE}/8` }])) });
    const local = pc.createDataChannel("collections");
    expect(local).toBe(pc.channels[1]); // Meet gets its own channel back
    local.dispatch("message", { data: gz(collectionsMessage([{ source: "9", device: `${SPACE}/9` }])) });
    await r.tick(0);
    expect(r.ofType("directory").flatMap((e) => e.entries)).toEqual([{ participant: `${SPACE}/9`, sources: ["9"] }]);
  });

  it("a slow inflate (many event-loop turns, as on a loaded CI machine) still lands before the check", async () => {
    const Real = globalThis.DecompressionStream;
    class SlowDecompression extends Real {
      constructor(format: CompressionFormat) {
        super(format);
        const slow = new TransformStream<Uint8Array, Uint8Array>({
          async transform(chunk, controller) {
            for (let i = 0; i < 200; i++) await new Promise((resolve) => setImmediate(resolve));
            controller.enqueue(chunk);
          },
        });
        Object.defineProperty(this, "readable", { value: super.readable.pipeThrough(slow) });
      }
    }
    vi.stubGlobal("DecompressionStream", SlowDecompression);
    try {
      const r = rig();
      const pc = r.newPC();
      pc.addRemoteTrack("a1", "3");
      pc.remoteChannel("collections").dispatch("message", { data: gz(collectionsMessage([{ source: "9", device: `${SPACE}/9` }])) });
      await r.tick(0);
      expect(r.ofType("directory").flatMap((e) => e.entries)).toEqual([{ participant: `${SPACE}/9`, sources: ["9"] }]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("SyncMeetingSpaceCollections responses feed the directory (self device) and raw", async () => {
    const body = syncResponse([{ device: `${SPACE}/12`, name: "Me Example", self: true }]);
    const response = new Response(body);
    const r = rig({ fetch: (async () => response) as unknown as typeof fetch });
    const pc = r.newPC();
    pc.addRemoteTrack("a1", "3");
    const got = await r.win.fetch!(SYNC_URL, { method: "POST" });
    expect(got).toBe(response);
    await r.tick(0);
    expect(r.ofType("directory").at(-1)!.entries).toEqual([{ participant: `${SPACE}/12`, name: "Me Example", is_self: true }]);
    expect(r.ofType("raw").find((e) => e.kind === "meet.sync")!.data).toEqual({ via: "fetch", text: body });
  });

  it("DOM tiles name devices every 3 s when Meet's messages have no name", async () => {
    const tiles = [{ id: `${SPACE}/1`, name: "From Tile" }];
    const document = {
      title: "Meet – Weekly sync",
      querySelectorAll: (selector: string) =>
        selector === "[data-participant-id]"
          ? tiles.map((t) => ({
              getAttribute: (a: string) => (a === "data-participant-id" ? t.id : null),
              hasAttribute: () => false,
              querySelector: (s: string) => (s === "span.notranslate" ? { textContent: t.name } : null),
            }))
          : [],
    };
    const r = rig({ document: document as unknown as Document });
    const pc = r.newPC();
    pc.addRemoteTrack("a1", "3");
    await r.tick(3000);
    expect(r.ofType("directory").at(-1)!.entries).toEqual([{ participant: `${SPACE}/1`, name: "From Tile" }]);
  });

  it("sends a title event when the page title changes", async () => {
    const r = rig();
    const pc = r.newPC();
    pc.addRemoteTrack("a1", "3");
    await r.tick(3000);
    expect(r.ofType("title")).toEqual([]);
    r.win.document.title = "Meet – Renamed";
    await r.tick(3000);
    expect(r.ofType("title")).toEqual([{ type: "title", t: Date.now(), title: "Renamed" }]);
    await r.tick(3000);
    expect(r.ofType("title")).toHaveLength(1);
  });
});

describe("meet adapter: the end of the call", () => {
  it("ends with no_media when no live lane and no connected peer connection remain for a few seconds", async () => {
    const r = rig();
    const pc = r.newPC();
    pc.setState("connected");
    const rx = pc.addRemoteTrack("a1", "3");
    rx.track.end();
    await r.tick(NO_MEDIA_MS * 2);
    expect(r.calls.filter((c) => c.op === "end")).toEqual([]); // the peer connection is still up
    pc.setState("disconnected");
    await r.tick(NO_MEDIA_MS - 1000);
    pc.setState("connecting"); // came back in time: the quiet period starts again
    await r.tick(NO_MEDIA_MS);
    pc.setState("closed");
    await r.tick(NO_MEDIA_MS + 1000);
    expect(r.calls.filter((c) => c.op === "end")).toEqual([{ op: "end", reason: "no_media" }]);
    await r.tick(NO_MEDIA_MS * 2);
    expect(r.calls.filter((c) => c.op === "end")).toHaveLength(1);
  });

  it("a live lane keeps the session even without a connected peer connection", async () => {
    const r = rig();
    const pc = r.newPC();
    pc.addRemoteTrack("a1", "3");
    pc.setState("failed");
    await r.tick(NO_MEDIA_MS * 3);
    expect(r.calls.filter((c) => c.op === "end")).toEqual([]);
  });

  it("ends with page_closed on pagehide, once", async () => {
    const r = rig();
    const pc = r.newPC();
    pc.addRemoteTrack("a1", "3");
    r.win.dispatch("pagehide");
    r.win.dispatch("pagehide");
    expect(r.calls.filter((c) => c.op === "end")).toEqual([{ op: "end", reason: "page_closed" }]);
  });

  it("a new call in the same page is a new session with fresh stream names and the directory again", async () => {
    const r = rig();
    const pc = r.newPC();
    pc.addRemoteTrack("a1", "3");
    pc.remoteChannel("collections").dispatch("message", { data: gz(collectionsMessage([{ source: "1", device: `${SPACE}/1` }])) });
    await r.tick(0);
    pc.senders.push({ track: new FakeTrack("mic-1") });
    await r.tick(1000);
    pc.senders[0]!.track!.end();
    (r.calls[1]!.track as FakeTrack).end();
    pc.setState("closed");
    await r.tick(NO_MEDIA_MS + 2000);
    expect(r.calls.filter((c) => c.op === "end")).toHaveLength(1);
    const before = r.ofType("directory").length;

    const pc2 = r.newPC();
    pc2.addRemoteTrack("b1", "3");
    expect(r.calls.filter((c) => c.op === "start")).toHaveLength(2);
    expect(r.records().slice(-1)).toEqual(["lane:lane0"]);
    expect(r.ofType("directory")).toHaveLength(before + 1);
  });
});

/** A document whose call controls are what `labels` say (tiles: none). */
function callDocument(screen: { labels: string[] }) {
  const controls = () =>
    screen.labels.map((label) => ({ getAttribute: (name: string) => (name === "aria-label" ? label : null), textContent: "" }));
  return {
    title: "Meet – Weekly sync",
    querySelectorAll: (selectors: string) => (selectors.includes("button") ? controls() : []),
  };
}

describe("meet adapter: leaving the call (Zen sends no pagehide, no peer-connection change)", () => {
  /** What the Zen session looked like: activity empty, the mic gone, the lane tracks still live. */
  async function inCall(labels: string[]) {
    const screen = { labels };
    const r = rig({ document: callDocument(screen) as unknown as Document });
    const pc = r.newPC();
    pc.setState("connected");
    const rx = pc.addRemoteTrack("a1", "3");
    const mic = new FakeTrack("mic-1");
    pc.senders.push({ track: mic });
    await r.tick(1000);
    return { r, pc, rx, mic, screen };
  }
  const ends = (r: Awaited<ReturnType<typeof inCall>>["r"]) => r.calls.filter((c) => c.op === "end");

  it("ends with left when the call controls are gone and the post-call screen shows", async () => {
    const { r, screen } = await inCall(["Leave call"]);
    await r.tick(DOM_POLL_MS * 3);
    expect(ends(r)).toEqual([]);
    screen.labels = ["Rejoin", "Return to home screen"];
    await r.tick(DOM_POLL_MS);
    expect(ends(r)).toEqual([{ op: "end", reason: "left" }]);
    await r.tick(DOM_POLL_MS * 3);
    expect(ends(r)).toHaveLength(1); // once
    expect(r.ofType("session_end").map((e) => e.reason)).toEqual(["left"]);
  });

  it("ends the same way on a Russian post-call screen", async () => {
    const { r, screen } = await inCall(["Покинуть видеовстречу"]);
    screen.labels = ["Подключиться снова"];
    await r.tick(DOM_POLL_MS);
    expect(ends(r)).toEqual([{ op: "end", reason: "left" }]);
  });

  it("controls that merely disappear (a re-render, no post-call screen) do not end the call", async () => {
    const { r, screen } = await inCall(["Leave call"]);
    screen.labels = [];
    await r.tick(DOM_POLL_MS * 5);
    expect(ends(r)).toEqual([]);
    screen.labels = ["Join now"]; // lobby-like screen
    await r.tick(DOM_POLL_MS * 5);
    expect(ends(r)).toEqual([]);
  });

  it("the post-call screen alone does not end a call that was never in progress here (no session)", async () => {
    const screen = { labels: ["Rejoin"] };
    const r = rig({ document: callDocument(screen) as unknown as Document });
    await r.tick(DOM_POLL_MS * 2);
    expect(ends(r)).toEqual([]);
    expect(r.calls.filter((c) => c.op === "start")).toEqual([]);
  });

  it("fallback: every lane muted and the mic gone for 15 s ends the call", async () => {
    const { r, pc, rx, mic } = await inCall([]); // no recognisable controls at all
    mic.end(); // the mic stream is removed
    pc.senders.length = 0;
    rx.track.muted = true; // no packets any more
    await r.tick(LEFT_QUIET_MS - 2000);
    expect(ends(r)).toEqual([]);
    await r.tick(3000);
    expect(ends(r)).toEqual([{ op: "end", reason: "left" }]);
  });

  it("fallback: silence alone does not end a live call (remote tracks stay unmuted under DTX)", async () => {
    const { r, pc, mic } = await inCall([]);
    mic.end();
    pc.senders.length = 0; // owner's mic gone, but the remote lane is not muted
    await r.tick(LEFT_QUIET_MS * 3);
    expect(ends(r)).toEqual([]);
  });

  it("fallback: muted lanes with the mic still there do not end the call, and the clock restarts when audio returns", async () => {
    const { r, pc, rx, mic } = await inCall([]);
    rx.track.muted = true;
    await r.tick(LEFT_QUIET_MS * 2);
    expect(ends(r)).toEqual([]); // the mic is still carried
    mic.end();
    pc.senders.length = 0;
    await r.tick(LEFT_QUIET_MS - 2000);
    rx.track.muted = false; // a packet came
    await r.tick(5000);
    rx.track.muted = true;
    await r.tick(LEFT_QUIET_MS - 2000);
    expect(ends(r)).toEqual([]);
    await r.tick(3000);
    expect(ends(r)).toEqual([{ op: "end", reason: "left" }]);
  });

  it("fallback never runs while the leave control is on the page: a silent live call stays", async () => {
    const { r, pc, rx, mic } = await inCall(["Leave call"]);
    mic.end();
    pc.senders.length = 0; // owner muted and Meet dropped the capture
    rx.track.muted = true; // everyone else muted, no packets
    await r.tick(LEFT_QUIET_MS * 3);
    expect(ends(r)).toEqual([]);
  });

  it("fallback still ends the call once the leave control is gone (post-call screen not recognised)", async () => {
    const { r, pc, rx, mic, screen } = await inCall(["Leave call"]);
    mic.end();
    pc.senders.length = 0;
    rx.track.muted = true;
    await r.tick(LEFT_QUIET_MS * 2);
    expect(ends(r)).toEqual([]);
    screen.labels = ["Something unrecognised"];
    await r.tick(LEFT_QUIET_MS + 2000);
    expect(ends(r)).toEqual([{ op: "end", reason: "left" }]);
  });

  it("a call that never had a mic track is not ended by muted lanes", async () => {
    const r = rig();
    const pc = r.newPC();
    pc.setState("connected");
    const rx = pc.addRemoteTrack("a1", "3");
    rx.track.muted = true;
    await r.tick(LEFT_QUIET_MS * 2);
    expect(r.calls.filter((c) => c.op === "end")).toEqual([]);
  });
});

describe("meet adapter: a call started from the new-meeting page", () => {
  it("emits a title with the meeting code once the page moves from /new to /<code>", async () => {
    const r = rig({ location: { pathname: "/new" } });
    const pc = r.newPC();
    pc.addRemoteTrack("a1", "3");
    expect(r.calls[0]).toEqual({ op: "start", meta: { meeting_code: "", title: "Weekly sync" } });
    await r.tick(DOM_POLL_MS);
    expect(r.ofType("title")).toEqual([]);
    r.win.location.pathname = "/abc-defg-hij";
    await r.tick(DOM_POLL_MS);
    expect(r.ofType("title")).toEqual([{ type: "title", t: Date.now(), title: "Weekly sync", meeting_code: "abc-defg-hij" }]);
    await r.tick(DOM_POLL_MS * 3);
    expect(r.ofType("title")).toHaveLength(1); // only the change from empty
  });

  it("a code and a new title at the same poll make one event", async () => {
    const r = rig({ location: { pathname: "/new" }, document: { title: "Meet", querySelectorAll: () => [] } as unknown as Document });
    r.newPC().addRemoteTrack("a1", "3");
    r.win.location.pathname = "/abc-defg-hij";
    r.win.document.title = "Meet – Standup";
    await r.tick(DOM_POLL_MS);
    expect(r.ofType("title")).toEqual([{ type: "title", t: Date.now(), title: "Standup", meeting_code: "abc-defg-hij" }]);
  });

  it("a rejoin after the call keeps the directory learnt during it (the late code is the meeting now)", async () => {
    const r = rig({ location: { pathname: "/new" } });
    const pc = r.newPC();
    pc.setState("connected");
    const rx = pc.addRemoteTrack("a1", "3");
    pc.remoteChannel("collections").dispatch("message", { data: gz(collectionsMessage([{ source: "1", device: `${SPACE}/1` }])) });
    await r.tick(0);
    r.win.location.pathname = "/abc-defg-hij";
    await r.tick(DOM_POLL_MS);
    rx.track.end();
    pc.setState("closed");
    await r.tick(NO_MEDIA_MS + 2000);
    expect(r.calls.filter((c) => c.op === "end")).toHaveLength(1);
    const before = r.ofType("directory").length;
    r.newPC().addRemoteTrack("b1", "3");
    expect(r.calls.filter((c) => c.op === "start")).toHaveLength(2);
    const again = r.ofType("directory").slice(before);
    expect(again).toHaveLength(1);
    expect(again[0]!.entries.map((e: { participant: string }) => e.participant)).toEqual([`${SPACE}/1`]);
  });

  it("a call that started with its code never sends one", async () => {
    const r = rig();
    r.newPC().addRemoteTrack("a1", "3");
    await r.tick(DOM_POLL_MS * 3);
    expect(r.ofType("title")).toEqual([]);
  });

  it("the page moving to another meeting during a call does not rewrite the code", async () => {
    const r = rig();
    r.newPC().addRemoteTrack("a1", "3");
    r.win.location.pathname = "/xyz-abcd-efg";
    await r.tick(DOM_POLL_MS * 2);
    expect(r.ofType("title").filter((e) => "meeting_code" in e)).toEqual([]);
  });
});

describe("meet adapter: a quick rejoin", () => {
  it("a call that starts while the core is still closing the previous one waits for it", async () => {
    const r = rig();
    let closing: (() => void) | null = null;
    const end = r.ctx.endSession;
    let open = false;
    r.ctx.endSession = (reason) => {
      open = true;
      closing = () => {
        open = false;
        end(reason);
      };
    };
    const sessionId = r.ctx.sessionId;
    r.ctx.sessionId = () => (open ? "meet-20261203T101530-k3x7" : sessionId());
    const pc = r.newPC();
    pc.addRemoteTrack("a1", "3");
    r.win.dispatch("pagehide"); // the adapter ends the call; the core is still stopping its recorders
    const pc2 = r.newPC();
    pc2.addRemoteTrack("b1", "3");
    expect(r.calls.filter((c) => c.op === "start")).toHaveLength(1); // not handed the old session
    await r.tick(300);
    expect(r.calls.filter((c) => c.op === "start")).toHaveLength(1);
    closing!();
    await r.tick(200);
    expect(r.calls.filter((c) => c.op === "start")).toHaveLength(2);
    expect(r.records()).toEqual(["lane:lane0", "lane:lane0"]);
  });
});

describe("meet adapter: another meeting in the same page", () => {
  it("forgets the previous meeting's participants when the meeting code changes", async () => {
    const fetchSync = async () => new Response(syncResponse([{ device: `${SPACE}/1`, name: "Me Example", self: true }]));
    const r = rig({ fetch: fetchSync as unknown as typeof fetch });
    const pc = r.newPC();
    await r.win.fetch!(SYNC_URL);
    await r.tick(0);
    pc.addRemoteTrack("a1", "3");
    expect(r.ofType("directory").flatMap((e) => e.entries).map((e) => e.participant)).toEqual([`${SPACE}/1`]);
    r.win.dispatch("pagehide");

    // Meet's single-page app moves to another meeting; what it learns there before the call is kept
    (r.win.location as { pathname: string }).pathname = "/xyz-abcd-efg";
    const pc2 = r.newPC();
    pc2.remoteChannel("collections").dispatch("message", { data: gz(collectionsMessage([{ source: "2", device: "spaces/s2/devices/2" }])) });
    await r.tick(0);
    const before = r.ofType("directory").length;
    pc2.addRemoteTrack("b1", "3");
    expect(r.calls.filter((c) => c.op === "start").at(-1)!.meta!.meeting_code).toBe("xyz-abcd-efg");
    const fresh = r.ofType("directory").slice(before).flatMap((e) => e.entries);
    expect(fresh).toEqual([{ participant: "spaces/s2/devices/2", sources: ["2"] }]);
  });

  it("a code change found only at the start of the call also resets", async () => {
    const r = rig();
    const pc = r.newPC();
    pc.remoteChannel("collections").dispatch("message", { data: gz(collectionsMessage([{ source: "1", device: `${SPACE}/1` }])) });
    await r.tick(0);
    (r.win.location as { pathname: string }).pathname = "/xyz-abcd-efg";
    pc.addRemoteTrack("a1", "3");
    expect(r.ofType("directory")).toEqual([]);
    expect(r.ofType("raw").filter((e) => e.kind === "meet.collections")).toEqual([]); // the old meeting's payloads too
  });
});

describe("meet adapter: never breaks Meet", () => {
  it("garbage on the collections channel is reported once per kind and never thrown", async () => {
    const r = rig();
    const pc = r.newPC();
    pc.addRemoteTrack("a1", "3");
    const channel = pc.remoteChannel("collections");
    const bad = {
      get data(): unknown {
        throw new Error("detached");
      },
    };
    expect(() => channel.dispatch("message", bad)).not.toThrow();
    expect(() => channel.dispatch("message", bad)).not.toThrow();
    channel.dispatch("message", { data: Uint8Array.from([0x1f, 0x8b, 0, 1, 2]).buffer }); // broken gzip
    channel.dispatch("message", { data: "a text frame" });
    await r.tick(0);
    expect(r.logs).toHaveLength(1);
    expect(r.ofType("directory")).toEqual([]);
    expect(r.ofType("raw").filter((e) => e.kind === "meet.collections").map((e) => e.data)).toEqual([
      { inflated: false, b64: "H4sAAQI=" },
      { text: "a text frame" },
    ]);
  });

  it("a peer connection that throws on every call does not break the pollers", async () => {
    const r = rig();
    const pc = r.newPC();
    const rx = pc.addRemoteTrack("a1", "3");
    rx.throwOnCsrc = true;
    pc.getSenders = () => {
      throw new Error("closed");
    };
    await r.tick(5000);
    expect(r.logs.length).toBeLessThanOrEqual(2); // csrc and mic, once each
    expect(r.calls.filter((c) => c.op === "end")).toEqual([]);
  });

  it("raw payloads waiting for a session are bounded", async () => {
    const r = rig();
    const pc = r.newPC();
    const channel = pc.remoteChannel("collections");
    for (let i = 0; i < 500; i++) channel.dispatch("message", { data: "x".repeat(1000) });
    await r.tick(0);
    pc.addRemoteTrack("a1", "3");
    const waiting = r.ofType("raw").filter((e) => e.kind === "meet.collections");
    expect(waiting.length).toBeGreaterThan(0);
    expect(waiting.length).toBeLessThanOrEqual(200);
  });
});

describe("meet adapter with the real core and relay", () => {
  it.each(["relay", "page"])("pagehide yields exactly one session_end (the relay's page_closed), %s listener first", async (first) => {
    const win = new FakeWindow();
    Object.assign(win, {
      location: { hostname: "meet.google.com", pathname: "/abc-defg-hij", href: "https://meet.google.com/abc-defg-hij" },
      document: { title: "Meet – Weekly sync", querySelectorAll: () => [] },
      performance: { timeOrigin: T0, now: () => Date.now() - T0 },
    });
    win.RTCPeerConnection = FakePC as unknown as typeof RTCPeerConnection; // the core hooks this class
    const runtime = new FakeRuntime();
    const relay = new Relay({ win, runtime, log: () => undefined });
    const recorders = new FakeRecorders();
    const core = new Core({
      win,
      adapters: [createMeetAdapter({ win: win as never, log: () => undefined })],
      recorders: () => recorders,
      log: () => undefined,
    });
    if (first === "relay") {
      relay.start();
      core.start();
    } else {
      core.start();
      relay.start();
    }
    const pc = new win.RTCPeerConnection() as unknown as FakePC;
    pc.addRemoteTrack("a1", "3");
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.eventTypes).toContain("session_start");
    expect(runtime.eventTypes).toContain("stream_added");

    win.fire("pagehide");
    await vi.advanceTimersByTimeAsync(2000);
    expect(runtime.eventTypes.filter((t) => t === "session_end")).toEqual(["session_end"]);
    const end = runtime.forwarded.flatMap((m) => (m.kind === "events" ? m.events : [])).find((e) => e.type === "session_end");
    expect(end).toMatchObject({ reason: "page_closed" });
  });
});
