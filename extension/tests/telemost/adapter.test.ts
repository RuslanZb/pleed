import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NO_MEDIA_MS, createTelemostAdapter, type TelemostWindow } from "../../src/page/adapters/telemost";
import { TELEMOST_MIX } from "../../src/page/adapters/telemost/goloom";
import type { AdapterContext } from "../../src/page/adapters/types";
import { Core } from "../../src/page/core";
import { adapters } from "../../src/page/main";
import { Relay } from "../../src/content/relay";
import { FakeRecorders, FakeRuntime, FakeWindow } from "../page-helpers";
import { Emitter, FakePC, FakeTrack, FakeWebSocket, fakeCtx } from "../fakes";
import frames from "../fixtures/telemost/goloom.json";

const T0 = 1_796_292_930_000;
const ROOM = "12345678901234";
const PATH = `/private-join/${ROOM}`;
const GOLOOM = "wss://goloom.strm.yandex.net/ws";
const SELF = frames.hello.hello.participantId;

beforeEach(() => {
  vi.useFakeTimers({ now: T0, toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

type Frame = Record<string, unknown>;
const text = (frame: Frame) => JSON.stringify(frame);
const slotsFrame = (speaking: string[], silent: string[] = []): Frame => ({
  uid: "u",
  slotsConfig: {
    slots: [
      { selfView: {}, vad: false },
      ...speaking.map((id) => ({ participant: { participantId: id }, vad: true })),
      ...silent.map((id) => ({ participant: { participantId: id }, vad: false })),
    ],
  },
});
const describeFrame = (...ds: { id: string; name?: string }[]): Frame => ({
  uid: "u",
  upsertDescription: { description: ds.map((d) => ({ id: d.id, meta: d.name ? { name: d.name } : {} })) },
});

class FakeTelemostWindow extends Emitter {
  location = { pathname: PATH };
  WebSocket: typeof WebSocket | undefined = FakeWebSocket as unknown as typeof WebSocket;
}

function rig(wrap?: (ctx: AdapterContext) => AdapterContext) {
  const nowRef = {
    get t() {
      return Date.now();
    },
  };
  const win = new FakeTelemostWindow();
  const logs: unknown[][] = [];
  const fake = fakeCtx(nowRef);
  const adapter = createTelemostAdapter({ win: win as unknown as TelemostWindow, log: (...args) => void logs.push(args) });
  adapter.attach(wrap ? wrap(fake.ctx) : fake.ctx);
  const open = (url = GOLOOM) => new (win.WebSocket as unknown as new (url: string) => FakeWebSocket)(url);
  const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const records = () => fake.calls.filter((c) => c.op === "record");
  const stops = () => fake.calls.filter((c) => c.op === "stop").map((c) => c.stream);
  const starts = () => fake.calls.filter((c) => c.op === "start");
  /** A socket that has seen the usual opening: our hello, the roster. */
  const joined = () => {
    const socket = open();
    socket.send(text(frames.hello));
    socket.deliver(text(frames.updateDescription));
    return socket;
  };
  return { ...fake, win, logs, adapter, open, advance, records, stops, starts, joined };
}

describe("telemost adapter: matching and registration", () => {
  it("matches the call frame on the Telemost hosts only", () => {
    const adapter = createTelemostAdapter({ win: new FakeTelemostWindow() as unknown as TelemostWindow });
    expect(adapter.platform).toBe("telemost");
    const at = (hostname: string, pathname: string) => adapter.matches({ hostname, pathname } as Location);
    expect(at("telemost.yandex.ru", "/private-join/123")).toBe(true);
    expect(at("telemost.360.yandex.ru", "/private-join/123")).toBe(true);
    expect(at("telemost.yandex.ru", "/j/123")).toBe(false); // the outer page has no call
    expect(at("telemost.yandex.com", "/private-join/123")).toBe(false); // unverified host
    expect(at("evil-telemost.yandex.ru.example", "/private-join/123")).toBe(false);
    expect(at("meet.google.com", "/private-join/123")).toBe(false);
  });

  it("is registered in the page entry after Meet", () => {
    expect(adapters.map((a) => a.platform)).toEqual(["meet", "telemost", "discord", "zoom"]);
    expect(adapters[1]!.matches({ hostname: "telemost.yandex.ru", pathname: PATH } as Location)).toBe(true);
  });

  it("does not need the encoded-frame tap", () => {
    expect(createTelemostAdapter({ win: new FakeTelemostWindow() as unknown as TelemostWindow }).encodedTap).toBeUndefined();
  });
});

describe("telemost adapter: the mix and the session", () => {
  it("starts a session on the mix track with the room code", () => {
    const r = rig();
    r.joined();
    const pc = r.newPC();
    pc.addRemoteTrack("v1", "video_AA", "video");
    expect(r.calls).toEqual([]);
    pc.addRemoteTrack("a1", "audio_AA");
    expect(r.calls[0]).toEqual({ op: "start", meta: { meeting_code: ROOM, title: "" } });
    expect(r.records().map((c) => `${c.kind}:${c.stream}`)).toEqual(["lane:mix"]);
  });

  it("records the mix as a multi mixed lane", () => {
    const r = rig();
    r.newPC().addRemoteTrack("a1", "audio_AA");
    const mix = r.records()[0]!;
    expect(mix.mixed).toEqual(TELEMOST_MIX);
    expect(mix.mixed).toMatchObject({ signal: "multi" });
    expect(mix.participant).toBeUndefined();
  });

  it("audio_AB is not recorded and is noted once per mid", () => {
    const r = rig();
    const pc = r.newPC();
    pc.addRemoteTrack("b1", "audio_AB"); // before the session: noted at its start
    expect(r.records()).toEqual([]);
    pc.addRemoteTrack("a1", "audio_AA");
    pc.addRemoteTrack("b2", "audio_AB");
    pc.addRemoteTrack("c1", "audio_AC");
    expect(r.records().map((c) => c.stream)).toEqual(["mix"]);
    expect(r.ofType("raw").filter((e) => e.kind === "telemost.extra_audio").map((e) => e.data)).toEqual([
      { mid: "audio_AB" },
      { mid: "audio_AC" },
    ]);
  });

  it("a later replacement after the mix ended is mix2, mix3; a live second track waits as standby", () => {
    const r = rig();
    const pc = r.newPC();
    const first = pc.addRemoteTrack("a1", "audio_AA");
    pc.addRemoteTrack("a2", "audio_AA"); // the mix is live: not recorded
    expect(r.records().map((c) => c.stream)).toEqual(["mix"]);
    first.track.end(); // the standby takes over at once
    expect(r.records().map((c) => c.stream)).toEqual(["mix", "mix2"]);
    expect(r.stops()).toEqual(["mix"]);
    const third = pc.addRemoteTrack("a3", "audio_AA");
    expect(third.track.readyState).toBe("live");
    expect(r.records().map((c) => c.stream)).toEqual(["mix", "mix2"]); // mix2 is live
    (r.records()[1]!.track as FakeTrack).end();
    expect(r.records().map((c) => c.stream)).toEqual(["mix", "mix2", "mix3"]);
    // a track that arrives after the mix ended is recorded at once
    (r.records()[2]!.track as FakeTrack).end();
    pc.addRemoteTrack("a4", "audio_AA");
    expect(r.records().map((c) => c.stream)).toEqual(["mix", "mix2", "mix3", "mix4"]);
  });

  it("the standby is also taken at the next poll when the ended event was missed", async () => {
    const r = rig();
    const pc = r.newPC();
    const first = pc.addRemoteTrack("a1", "audio_AA");
    pc.addRemoteTrack("a2", "audio_AA");
    first.track.readyState = "ended"; // no event
    await r.advance(1000);
    expect(r.records().map((c) => c.stream)).toEqual(["mix", "mix2"]);
  });

  it("a replaced mix gets the speaking set again on the new stream and the old one is cleared", () => {
    const r = rig();
    const socket = r.joined();
    const pc = r.newPC();
    const first = pc.addRemoteTrack("a1", "audio_AA");
    socket.deliver(text(slotsFrame(["p-boris"])));
    first.track.end();
    pc.addRemoteTrack("a2", "audio_AA");
    expect(r.ofType("activity").map((e) => e.changes)).toEqual([
      [{ stream: "mix", sources: ["p-boris"] }],
      [{ stream: "mix", sources: [] }],
      [{ stream: "mix2", sources: ["p-boris"] }],
    ]);
  });
});

describe("telemost adapter: activity", () => {
  it("emits activity only on change, with epoch-ms t", async () => {
    const r = rig();
    const socket = r.joined();
    r.newPC().addRemoteTrack("a1", "audio_AA");
    expect(r.ofType("activity")).toEqual([]); // nobody speaks yet
    await r.advance(2000);
    socket.deliver(text(slotsFrame(["p-anna"])));
    socket.deliver(text(slotsFrame(["p-anna"], ["p-boris"]))); // the same set again
    await r.advance(500);
    socket.deliver(text(slotsFrame([], ["p-anna"])));
    socket.deliver(text(slotsFrame([])));
    expect(r.ofType("activity")).toEqual([
      { type: "activity", t: T0 + 2000, changes: [{ stream: "mix", sources: ["p-anna"] }] },
      { type: "activity", t: T0 + 2500, changes: [{ stream: "mix", sources: [] }] },
    ]);
  });

  it("overlap emits both participants", () => {
    const r = rig();
    const socket = r.joined();
    r.newPC().addRemoteTrack("a1", "audio_AA");
    socket.deliver(text(slotsFrame(["p-boris", "p-anna"])));
    expect(r.ofType("activity")[0]!.changes).toEqual([{ stream: "mix", sources: ["p-anna", "p-boris"] }]);
  });

  it("the speaking set from before the session is told at its start; self view and screen share are not people", () => {
    const r = rig();
    const socket = r.joined();
    socket.deliver(text(frames.slotsConfig));
    expect(r.events).toEqual([]);
    r.newPC().addRemoteTrack("a1", "audio_AA");
    expect(r.ofType("activity")[0]!.changes).toEqual([{ stream: "mix", sources: ["p-anna", "p-boris"] }]);
  });

  it("reports the slot count as raw telemost.slots when it changes", () => {
    const r = rig();
    const socket = r.joined();
    socket.deliver(text(slotsFrame([], ["p-anna"]))); // 2 slots incl. self view, before the session
    r.newPC().addRemoteTrack("a1", "audio_AA");
    socket.deliver(text(slotsFrame(["p-anna"], ["p-boris"]))); // 3
    socket.deliver(text(slotsFrame([], ["p-anna", "p-boris"]))); // 3 again
    socket.deliver(text(frames.slotsConfig)); // 8
    expect(r.ofType("raw").filter((e) => e.kind === "telemost.slots").map((e) => e.data)).toEqual([
      { count: 2 },
      { count: 3 },
      { count: 8 },
    ]);
  });
});

describe("telemost adapter: directory", () => {
  it("directory from the roster snapshot, self from hello with is_self", () => {
    const r = rig();
    r.joined();
    r.newPC().addRemoteTrack("a1", "audio_AA");
    const directory = r.ofType("directory");
    expect(directory).toHaveLength(1);
    expect(directory[0]!.entries).toEqual([
      { participant: "p-anna", name: "Анна", sources: ["p-anna"] },
      { participant: "p-boris", name: "Борис", sources: ["p-boris"] },
      { participant: "p-noname", sources: ["p-noname"] },
      { participant: SELF, name: "Ведущий", sources: [SELF], is_self: true },
    ]);
  });

  it("participant joining mid-call is named: the activity carries the id first, the directory names it later", () => {
    const r = rig();
    const socket = r.joined();
    r.newPC().addRemoteTrack("a1", "audio_AA");
    socket.deliver(text(slotsFrame(["p-new"])));
    expect(r.ofType("activity")[0]!.changes).toEqual([{ stream: "mix", sources: ["p-new"] }]);
    const before = r.ofType("directory").length;
    socket.deliver(text(describeFrame({ id: "p-new", name: "Новенький" })));
    const directory = r.ofType("directory");
    expect(directory).toHaveLength(before + 1);
    expect(directory.at(-1)!.entries).toEqual([{ participant: "p-new", name: "Новенький", sources: ["p-new"] }]);
  });

  it("rename upserts the new name; an unchanged roster sends nothing; an upsert without a name keeps it", () => {
    const r = rig();
    const socket = r.joined();
    r.newPC().addRemoteTrack("a1", "audio_AA");
    const before = r.ofType("directory").length;
    socket.deliver(text(describeFrame({ id: "p-anna", name: "Анна" }))); // same
    expect(r.ofType("directory")).toHaveLength(before);
    socket.deliver(text(describeFrame({ id: "p-anna", name: "Анна К." })));
    expect(r.ofType("directory").at(-1)!.entries).toEqual([{ participant: "p-anna", name: "Анна К.", sources: ["p-anna"] }]);
    socket.deliver(text(describeFrame({ id: "p-anna" }))); // meta without a name
    expect(r.ofType("directory")).toHaveLength(before + 1);
  });

  it("removeDescription keeps the name: a snapshot taken after it still names the participant", () => {
    const r = rig();
    const socket = r.joined();
    socket.deliver(text(frames.removeDescription)); // p-anna leaves before the mix track shows up
    r.newPC().addRemoteTrack("a1", "audio_AA");
    expect(r.ofType("directory")[0]!.entries).toContainEqual({ participant: "p-anna", name: "Анна", sources: ["p-anna"] });
  });

  it("removeDescription during the call changes nothing", () => {
    const r = rig();
    const socket = r.joined();
    r.newPC().addRemoteTrack("a1", "audio_AA");
    const before = r.events.length;
    socket.deliver(text(frames.removeDescription));
    expect(r.events).toHaveLength(before);
  });

  it("the hello after the session started adds the self entry", () => {
    const r = rig();
    const socket = r.open();
    r.newPC().addRemoteTrack("a1", "audio_AA");
    socket.send(text(frames.hello));
    expect(r.ofType("directory").at(-1)!.entries).toEqual([{ participant: SELF, name: "Ведущий", sources: [SELF], is_self: true }]);
  });

  it("our own roster entry becomes the self entry, not a second participant", () => {
    const r = rig();
    const socket = r.open();
    socket.send(text(frames.hello));
    socket.deliver(text(describeFrame({ id: SELF, name: "Ведущий (я)" }), ));
    r.newPC().addRemoteTrack("a1", "audio_AA");
    expect(r.ofType("directory")[0]!.entries).toEqual([{ participant: SELF, name: "Ведущий (я)", sources: [SELF], is_self: true }]);
  });

  it("self carries its own id as a source, so a VAD slot with our id is silence to the daemon", () => {
    const r = rig();
    const socket = r.joined();
    r.newPC().addRemoteTrack("a1", "audio_AA");
    socket.deliver(text(slotsFrame(["p-anna", SELF])));
    expect(r.ofType("activity").at(-1)!.changes).toEqual([{ stream: "mix", sources: ["p-anna", SELF].sort() }]);
    expect(r.ofType("directory")[0]!.entries).toContainEqual({ participant: SELF, name: "Ведущий", sources: [SELF], is_self: true });
  });
});

describe("telemost adapter: the end", () => {
  it("leaveRoom ends with left", () => {
    const r = rig();
    const socket = r.joined();
    r.newPC().addRemoteTrack("a1", "audio_AA");
    socket.send(text(frames.leaveRoom));
    expect(r.calls.filter((c) => c.op === "end")).toEqual([{ op: "end", reason: "left" }]);
  });

  it("a leaveRoom with no call running does nothing", () => {
    const r = rig();
    const socket = r.joined();
    socket.send(text(frames.leaveRoom));
    expect(r.calls).toEqual([]);
  });

  it("pagehide ends with page_closed, once", () => {
    const r = rig();
    r.newPC().addRemoteTrack("a1", "audio_AA");
    r.win.dispatch("pagehide");
    r.win.dispatch("pagehide");
    expect(r.calls.filter((c) => c.op === "end")).toEqual([{ op: "end", reason: "page_closed" }]);
  });

  it("no live mix and no connected pc for 5 s ends with no_media", async () => {
    const r = rig();
    const pc = r.newPC();
    const mix = pc.addRemoteTrack("a1", "audio_AA");
    pc.setState("connected");
    mix.track.end();
    await r.advance(NO_MEDIA_MS * 3);
    expect(r.calls.filter((c) => c.op === "end")).toEqual([]); // the connection is still up
    pc.setState("failed");
    await r.advance(NO_MEDIA_MS - 1000);
    expect(r.calls.filter((c) => c.op === "end")).toEqual([]);
    await r.advance(2000);
    expect(r.calls.filter((c) => c.op === "end")).toEqual([{ op: "end", reason: "no_media" }]);
  });

  it("a live mix keeps the call alive without any connected pc state", async () => {
    const r = rig();
    r.newPC().addRemoteTrack("a1", "audio_AA");
    await r.advance(NO_MEDIA_MS * 3);
    expect(r.calls.filter((c) => c.op === "end")).toEqual([]);
  });
});

describe("telemost adapter: the microphone", () => {
  it("a mic that was on before the session is recorded at its start, not before", async () => {
    const r = rig();
    const pc = r.newPC();
    pc.senders.push({ track: new FakeTrack("mic-1") });
    await r.advance(3000);
    expect(r.records()).toEqual([]); // no session yet: nothing is followed
    pc.addRemoteTrack("a1", "audio_AA");
    expect(r.records().map((c) => `${c.kind}:${c.stream}`)).toEqual(["lane:mix", "mic:mic"]);
  });

  it("follows the mic every second: a swap is mic2, no sender stops it", async () => {
    const r = rig();
    const pc = r.newPC();
    pc.addRemoteTrack("a1", "audio_AA");
    expect(r.records().map((c) => c.stream)).toEqual(["mix"]);
    pc.senders.push({ track: new FakeTrack("m1") });
    await r.advance(1000);
    expect(r.records().map((c) => c.stream)).toEqual(["mix", "mic"]);
    pc.senders[0] = { track: new FakeTrack("m2") };
    await r.advance(1000);
    expect(r.records().map((c) => c.stream)).toEqual(["mix", "mic", "mic2"]);
    expect(r.stops()).toEqual(["mic"]);
  });
});

describe("telemost adapter: a second call in the frame", () => {
  it("does not inherit the first call's roster, speaking set or self", () => {
    const r = rig();
    const first = r.joined();
    const pc = r.newPC();
    pc.addRemoteTrack("a1", "audio_AA");
    first.deliver(text(slotsFrame(["p-anna"])));
    first.send(text(frames.leaveRoom));
    expect(r.starts()).toHaveLength(1);

    const second = r.open(); // the new call's socket
    second.deliver(text(describeFrame({ id: "p-new", name: "Новенький" })));
    pc.addRemoteTrack("a2", "audio_AA");
    expect(r.starts()).toHaveLength(2);
    expect(r.records().map((c) => c.stream)).toEqual(["mix", "mix"]); // names start over per session
    const snapshot = r.ofType("directory").at(-1)!;
    expect(snapshot.entries).toEqual([{ participant: "p-new", name: "Новенький", sources: ["p-new"] }]);
    expect(r.ofType("activity")).toHaveLength(1); // only the first call's: nobody speaks in the second yet
  });

  it("a socket for another room ends the running session with left; the new room is a new session with its code", async () => {
    const r = rig();
    const first = r.joined();
    const pc = r.newPC();
    pc.addRemoteTrack("a1", "audio_AA");
    first.deliver(text(slotsFrame(["p-anna"])));
    r.win.location.pathname = "/private-join/98765432109876"; // Telemost moved to another room without a leaveRoom
    r.open();
    expect(r.calls.filter((c) => c.op === "end").map((c) => c.reason)).toEqual(["left"]);
    pc.addRemoteTrack("a2", "audio_AA");
    await r.advance(200);
    const starts = r.starts();
    expect(starts).toHaveLength(2);
    expect((starts[1] as { meta?: { meeting_code?: string } }).meta?.meeting_code).toBe("98765432109876");
  });

  it("a reconnect during a call keeps the roster", () => {
    const r = rig();
    r.joined();
    r.newPC().addRemoteTrack("a1", "audio_AA");
    const again = r.open(); // the same call, the socket was re-opened
    again.deliver(text(describeFrame({ id: "p-vera", name: "Вера" })));
    expect(r.ofType("directory").at(-1)!.entries).toEqual([{ participant: "p-vera", name: "Вера", sources: ["p-vera"] }]);
    again.send(text(frames.leaveRoom));
    expect(r.calls.filter((c) => c.op === "end")).toHaveLength(1);
  });

  it("waits for the core to finish closing the previous session, then starts the new one", async () => {
    let held = false;
    const r = rig((ctx) => ({
      ...ctx,
      sessionId: () => (held ? "telemost-previous" : ctx.sessionId()),
      endSession: (reason) => {
        held = true; // the core is still stopping recorders
        ctx.endSession(reason);
      },
    }));
    const socket = r.joined();
    const pc = r.newPC();
    pc.addRemoteTrack("a1", "audio_AA");
    socket.send(text(frames.leaveRoom));
    expect(held).toBe(true);
    r.open();
    pc.addRemoteTrack("a2", "audio_AA");
    await r.advance(300);
    expect(r.starts()).toHaveLength(1); // the old session would have been handed back
    held = false;
    await r.advance(150);
    expect(r.starts()).toHaveLength(2);
    expect(r.records().filter((c) => c.stream === "mix")).toHaveLength(2);
  });

  it("does not wait forever for a core that never lets go", async () => {
    const r = rig((ctx) => ({ ...ctx, sessionId: () => "telemost-stuck" }));
    const pc = r.newPC();
    pc.addRemoteTrack("a1", "audio_AA");
    r.win.dispatch("pagehide");
    pc.addRemoteTrack("a2", "audio_AA");
    await r.advance(4000);
    expect(r.starts()).toHaveLength(1);
    await r.advance(1500);
    expect(r.starts()).toHaveLength(2);
  });
});

describe("telemost adapter: safety", () => {
  it("hello credentials appear in no event", () => {
    const r = rig();
    const socket = r.joined();
    r.newPC().addRemoteTrack("a1", "audio_AA");
    socket.deliver(text(frames.slotsConfig));
    socket.send(text(frames.hello));
    socket.send(text(frames.leaveRoom));
    const all = JSON.stringify(r.events);
    expect(all).not.toContain("FIXTURE-CREDENTIALS-DO-NOT-LEAK");
    expect(all).not.toContain("FIXTURE-SESSION-SECRET-DO-NOT-LEAK");
    expect(all).not.toContain("credentials");
    expect(JSON.stringify(r.logs)).not.toContain("FIXTURE-");
  });

  it("malformed frames never throw into the page and emit nothing", () => {
    const r = rig();
    const socket = r.open();
    r.newPC().addRemoteTrack("a1", "audio_AA");
    const before = r.events.length;
    for (const data of ["not json", "[]", "5", "null", '{"slotsConfig": 5}', '{"updateDescription": {"description": "x"}}', new ArrayBuffer(8), 42, undefined]) {
      expect(() => socket.deliver(data)).not.toThrow();
      expect(() => socket.send(data)).not.toThrow();
    }
    expect(r.events).toHaveLength(before);
  });

  it("a context that throws never throws into the page, and is logged once per kind", () => {
    const r = rig((ctx) => ({
      ...ctx,
      emit: () => {
        throw new Error("emit broke");
      },
    }));
    const socket = r.joined();
    r.newPC().addRemoteTrack("a1", "audio_AA");
    expect(() => socket.deliver(text(slotsFrame(["p-anna"])))).not.toThrow();
    expect(() => socket.deliver(text(slotsFrame(["p-boris"])))).not.toThrow();
    expect(() => socket.deliver(text(describeFrame({ id: "p-x", name: "X" })))).not.toThrow();
    expect(r.logs.length).toBeGreaterThan(0);
    expect(r.logs.length).toBeLessThanOrEqual(3);
  });

  it("a track hook that fails stays out of the page", () => {
    const r = rig((ctx) => ({
      ...ctx,
      recordTrack: () => {
        throw new Error("record broke");
      },
    }));
    const pc = r.newPC();
    expect(() => pc.addRemoteTrack("a1", "audio_AA")).not.toThrow();
    expect(r.logs.some((l) => String(l[0]).includes("track"))).toBe(true);
  });

  it("a window without WebSocket still records the mix", () => {
    const r = rig();
    r.win.WebSocket = undefined;
    r.newPC().addRemoteTrack("a1", "audio_AA");
    expect(r.starts()).toHaveLength(1);
  });

  it("leaves other sockets alone", () => {
    const r = rig();
    const other = r.open("wss://other.example/socket");
    expect(Object.keys(other.listeners)).toEqual([]);
  });
});

describe("telemost adapter with the real core and relay", () => {
  it("through Core and Relay: allow, stream_added with mixed, chunks", async () => {
    const win = new FakeWindow();
    Object.assign(win, {
      location: { hostname: "telemost.yandex.ru", pathname: PATH, href: `https://telemost.yandex.ru${PATH}` },
      WebSocket: FakeWebSocket,
    });
    win.RTCPeerConnection = FakePC as unknown as typeof RTCPeerConnection; // the core hooks this class
    const runtime = new FakeRuntime();
    runtime.config = { paired: true, platforms: { telemost: { enabled: true, start: "always" } }, exclude: [] };
    const relay = new Relay({ win, runtime, log: () => undefined });
    const recorders = new FakeRecorders();
    const core = new Core({
      win,
      adapters: [createTelemostAdapter({ win: win as never, log: () => undefined })],
      recorders: () => recorders,
      log: () => undefined,
    });
    relay.start();
    core.start();

    const socket = new ((win as unknown as { WebSocket: new (url: string) => FakeWebSocket }).WebSocket)(GOLOOM);
    socket.send(text(frames.hello));
    socket.deliver(text(frames.updateDescription));
    const pc = new win.RTCPeerConnection() as unknown as FakePC;
    pc.addRemoteTrack("a1", "audio_AA");
    await vi.advanceTimersByTimeAsync(0);
    socket.deliver(text(slotsFrame(["p-anna"])));
    recorders.chunk(0);
    await vi.advanceTimersByTimeAsync(0); // Telemost has no title: the relay does not wait for one

    const events = runtime.forwarded.flatMap((m) => (m.kind === "events" ? m.events : []));
    expect(events.find((e) => e.type === "session_start")).toMatchObject({ platform: "telemost", meeting_code: ROOM });
    expect(events.find((e) => e.type === "stream_added")).toMatchObject({ stream: "mix", kind: "lane", mixed: TELEMOST_MIX });
    expect(runtime.forwarded.some((m) => m.kind === "chunk")).toBe(true);
    expect(events.find((e) => e.type === "activity")).toMatchObject({ changes: [{ stream: "mix", sources: ["p-anna"] }] });
    expect(JSON.stringify(runtime.forwarded)).not.toContain("FIXTURE-");

    win.fire("pagehide");
    await vi.advanceTimersByTimeAsync(2000);
    expect(runtime.eventTypes.filter((t) => t === "session_end")).toEqual(["session_end"]);
  });
});
