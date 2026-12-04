// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONTINUE_MS, CALL_REGION_SELECTOR, NAMES_MS, createDiscordAdapter, type DiscordWindow } from "../../src/page/adapters/discord";
import type { AdapterContext } from "../../src/page/adapters/types";
import { Core } from "../../src/page/core";
import { adapters } from "../../src/page/main";
import { Relay, TITLE_WAIT_MS } from "../../src/content/relay";
import { FakeRecorders, FakeRuntime, FakeWindow } from "../page-helpers";
import { Emitter, FakePC, FakeReceiver, FakeTrack, FakeWebSocket, fakeCtx } from "../fakes";
import frames from "../fixtures/discord/voice.json";

const T0 = 1_796_292_930_000;
const VOICE = "wss://c-sin01-0123.discord.media/?v=8";
const SERVER = "111111111111111111";
const CHANNEL = "222222222222222222";
const OTHER_CHANNEL = "666666666666666666";
const SELF = "333333333333333333";
const ANNA = "444444444444444444";
const BORIS = "555555555555555555";
const CODE = `${SERVER}/${CHANNEL}`;

beforeEach(() => {
  vi.useFakeTimers({ now: T0, toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
});
afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

type Frame = Record<string, unknown>;
const text = (frame: Frame) => JSON.stringify(frame);
const identifyFor = (channel: string, server = SERVER): Frame => ({
  op: 0,
  d: { server_id: server, channel_id: channel, user_id: SELF, session_id: "SESSION-NOT-REAL", token: "TOKEN-NOT-REAL" },
});
const stream = (userId: string, ssrc = 4002) => `${userId}-${ssrc}`;
const avatar = (id: string) => `https://cdn.discordapp.com/avatars/${id}/a_0123456789abcdef.webp?size=32`;
const tile = (id: string, name: string) =>
  `<li class="voiceUser"><div class="avatarContainer"><img class="avatar" src="${avatar(id)}"></div><span class="username_x1">${name}</span></li>`;
const page = (html: string): HTMLElement => {
  const el = document.createElement("div");
  el.innerHTML = html;
  document.body.append(el);
  return el;
};

class FakeDiscordWindow extends Emitter {
  WebSocket: typeof WebSocket | undefined = FakeWebSocket as unknown as typeof WebSocket;
}

function rig(wrap?: (ctx: AdapterContext) => AdapterContext) {
  const nowRef = {
    get t() {
      return Date.now();
    },
  };
  const win = new FakeDiscordWindow();
  const logs: unknown[][] = [];
  const fake = fakeCtx(nowRef);
  const adapter = createDiscordAdapter({ win: win as unknown as DiscordWindow, document, log: (...args) => void logs.push(args) });
  adapter.attach(wrap ? wrap(fake.ctx) : fake.ctx);
  const open = (url = VOICE) => new (win.WebSocket as unknown as new (url: string) => FakeWebSocket)(url);
  const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const records = () => fake.calls.filter((c) => c.op === "record");
  const participants = () => records().filter((c) => c.kind === "participant");
  const stops = () => fake.calls.filter((c) => c.op === "stop").map((c) => c.stream);
  const starts = () => fake.calls.filter((c) => c.op === "start");
  const ends = () => fake.calls.filter((c) => c.op === "end");
  /** The usual opening of a call: the call socket with our identify, then the call connection. */
  const join = (channel = CHANNEL) => {
    const socket = open();
    socket.send(text(identifyFor(channel)));
    const pc = fake.newPC();
    return { socket, pc };
  };
  const remote = (pc: FakePC, userId: string, ssrc = 4002, id = `t-${userId}-${ssrc}`) =>
    pc.addRemoteTrack(id, "0", "audio", [stream(userId, ssrc)]);
  return { ...fake, win, logs, adapter, open, advance, records, participants, stops, starts, ends, join, remote };
}

describe("discord adapter: matching and registration", () => {
  it("matches the three web hosts only", () => {
    const adapter = createDiscordAdapter({ win: new FakeDiscordWindow() as unknown as DiscordWindow, document });
    expect(adapter.platform).toBe("discord");
    const at = (hostname: string) => adapter.matches({ hostname } as Location);
    expect(at("discord.com")).toBe(true);
    expect(at("ptb.discord.com")).toBe(true);
    expect(at("canary.discord.com")).toBe(true);
    expect(at("support.discord.com")).toBe(false);
    expect(at("discord.com.example")).toBe(false);
    expect(at("meet.google.com")).toBe(false);
  });

  it("is registered in the page entry after Telemost", () => {
    expect(adapters.map((a) => a.platform)).toEqual(["meet", "telemost", "discord", "zoom"]);
    expect(adapters[2]!.matches({ hostname: "discord.com" } as Location)).toBe(true);
  });

  it("does not use the encoded-frame tap (DAVE decryption runs there)", () => {
    expect(createDiscordAdapter({ win: new FakeDiscordWindow() as unknown as DiscordWindow, document }).encodedTap).toBeUndefined();
  });
});

describe("discord adapter: start and participant streams", () => {
  it("a call where nobody else speaks still records the mic", () => {
    const r = rig();
    const { pc } = r.join();
    pc.senders.push({ track: new FakeTrack("mic-1") });
    expect(r.calls).toEqual([]); // not connected yet
    pc.setState("connected");
    expect(r.starts()).toHaveLength(1);
    expect(r.records().map((c) => `${c.kind}:${c.stream}`)).toEqual(["mic:mic"]);
  });

  it("starts on the first participant track, before the connection reports connected", () => {
    const r = rig();
    const { pc } = r.join();
    r.remote(pc, ANNA);
    expect(r.starts()).toHaveLength(1);
    expect(r.participants()).toHaveLength(1);
    pc.setState("connected");
    expect(r.starts()).toHaveLength(1);
  });

  it("a connection that is connected without an event starts at the next poll", async () => {
    const r = rig();
    const { pc } = r.join();
    pc.connectionState = "connected";
    await r.advance(1000);
    expect(r.starts()).toHaveLength(1);
  });

  it("each remote user gets a participant stream with their id", () => {
    const r = rig();
    const { pc } = r.join();
    pc.setState("connected");
    r.remote(pc, ANNA, 4002);
    r.remote(pc, BORIS, 4003);
    expect(r.participants().map((c) => `${c.stream}:${c.participant}`)).toEqual([`p0:${ANNA}`, `p1:${BORIS}`]);
    expect(r.participants().every((c) => c.mixed === undefined)).toBe(true);
    expect(r.starts()).toHaveLength(1);
  });

  it("padding and default tracks are ignored", () => {
    const r = rig();
    const { pc } = r.join();
    pc.setState("connected");
    pc.addRemoteTrack("t1", "0", "audio", ["default-4002"]);
    pc.addRemoteTrack("t2", "1", "audio", []);
    pc.addRemoteTrack("t3", "2", "audio", ["{00000000-0000-4000-8000-000000000001}"]);
    pc.addRemoteTrack("t4", "3", "video", [stream(ANNA)]);
    expect(r.participants()).toEqual([]);
  });

  it("a new ssrc for a user replaces their stream; the same track again is ignored", () => {
    const r = rig();
    const { pc } = r.join();
    pc.setState("connected");
    const first = r.remote(pc, ANNA, 4002);
    pc.dispatch("track", { track: first.track, receiver: first, transceiver: { mid: "0" }, streams: [{ id: stream(ANNA, 4002) }] });
    expect(r.participants()).toHaveLength(1);
    r.remote(pc, ANNA, 4009);
    expect(r.stops()).toEqual(["p0"]);
    expect(r.participants().map((c) => `${c.stream}:${c.participant}`)).toEqual([`p0:${ANNA}`, `p1:${ANNA}`]);
  });

  it("op 13 stops that user's stream", () => {
    const r = rig();
    const { socket, pc } = r.join();
    pc.setState("connected");
    r.remote(pc, ANNA);
    r.remote(pc, BORIS, 4003);
    socket.deliver(text(frames.disconnected));
    expect(r.stops()).toEqual(["p0"]);
    socket.deliver(text(frames.disconnected)); // twice: nothing more
    expect(r.stops()).toEqual(["p0"]);
  });

  it("mute keeps recording; the track ending stops it", () => {
    const r = rig();
    const { pc } = r.join();
    pc.setState("connected");
    const anna = r.remote(pc, ANNA);
    anna.track.muted = true;
    anna.track.dispatch("mute");
    expect(r.stops()).toEqual([]);
    anna.track.end();
    expect(r.stops()).toEqual(["p0"]);
  });

  it("a track that ended before the session started is not recorded", () => {
    const r = rig();
    const { pc } = r.join();
    const stale = pc.addRemoteTrack("t1", "0", "audio", [stream(ANNA)]); // starts the session
    stale.track.end();
    expect(r.participants()).toHaveLength(1);
    expect(r.stops()).toEqual(["p0"]);
  });
});

describe("discord adapter: meeting code, title, directory", () => {
  it("meeting code from the identity, title from the channel link", () => {
    page(`<nav><a href="/channels/${SERVER}/${CHANNEL}">General</a><a href="/channels/${SERVER}/999">Other</a></nav>`);
    const r = rig();
    const { pc } = r.join();
    pc.setState("connected");
    expect(r.starts()[0]!.meta).toEqual({ meeting_code: CODE, title: "General" });
  });

  it("a direct call is @me/<channel>", () => {
    const r = rig();
    const socket = r.open();
    socket.send(text(frames.identifyDm));
    r.newPC().setState("connected");
    expect(r.starts()[0]!.meta).toEqual({ meeting_code: `@me/${CHANNEL}`, title: "" });
  });

  it("no identity yet: the session starts with an empty code", () => {
    const r = rig();
    r.newPC().setState("connected");
    expect(r.starts()[0]!.meta).toEqual({ meeting_code: "", title: "" });
  });

  it("a title that appears after the start is sent as a title event", async () => {
    const r = rig();
    const { pc } = r.join();
    pc.setState("connected");
    expect(r.ofType("title")).toEqual([]);
    page(`<a href="/channels/${SERVER}/${CHANNEL}">General</a>`);
    await r.advance(NAMES_MS);
    expect(r.ofType("title")).toEqual([{ type: "title", t: T0 + NAMES_MS, title: "General" }]);
    await r.advance(NAMES_MS * 2);
    expect(r.ofType("title")).toHaveLength(1);
  });

  it("op 11 ids and track owners are entries; self from the identity is_self; names from the dom", () => {
    page(`<ul>${tile(ANNA, "Анна")}${tile(SELF, "Ведущий")}</ul>`);
    const r = rig();
    const { socket, pc } = r.join();
    socket.deliver(text(frames.connected)); // self, Anna, Boris
    pc.setState("connected");
    const directory = r.ofType("directory");
    expect(directory).toHaveLength(1);
    expect(directory[0]!.entries).toEqual([
      { participant: SELF, name: "Ведущий", is_self: true },
      { participant: ANNA, name: "Анна" },
      { participant: BORIS },
    ]);
    r.remote(pc, "777777777777777777", 4010);
    expect(r.ofType("directory").at(-1)!.entries).toEqual([{ participant: "777777777777777777" }]);
  });

  it("self is listed even when op 11 does not name them", () => {
    const r = rig();
    const { pc } = r.join();
    pc.setState("connected");
    expect(r.ofType("directory")[0]!.entries).toEqual([{ participant: SELF, is_self: true }]);
  });

  it("names update on rename and an unchanged dom sends nothing", async () => {
    const view = page(`<ul>${tile(ANNA, "Анна")}</ul>`);
    const r = rig();
    const { pc } = r.join();
    pc.setState("connected");
    r.remote(pc, ANNA);
    const before = r.ofType("directory").length;
    await r.advance(NAMES_MS * 2);
    expect(r.ofType("directory")).toHaveLength(before);
    view.innerHTML = `<ul>${tile(ANNA, "Анна К.")}</ul>`;
    await r.advance(NAMES_MS);
    expect(r.ofType("directory").at(-1)!.entries).toEqual([{ participant: ANNA, name: "Анна К." }]);
  });

  it("a participant shown in the dom only after the track gets the name later", async () => {
    const r = rig();
    const { pc } = r.join();
    pc.setState("connected");
    r.remote(pc, BORIS);
    page(`<ul>${tile(BORIS, "Борис")}</ul>`);
    await r.advance(NAMES_MS);
    expect(r.ofType("directory").at(-1)!.entries).toEqual([{ participant: BORIS, name: "Борис" }]);
  });

  it("names are read from the call region only when there is one", async () => {
    page(
      `<aside class="members">${tile(ANNA, "Анна из чата")}</aside><div class="callContainer_z">${tile(ANNA, "Анна")}${tile(BORIS, "Борис")}</div>`,
    );
    expect(document.querySelectorAll(CALL_REGION_SELECTOR)).toHaveLength(1);
    const r = rig();
    const { pc } = r.join();
    pc.setState("connected");
    r.remote(pc, ANNA);
    r.remote(pc, BORIS, 4003);
    const names = Object.fromEntries(r.ofType("directory").flatMap((e) => e.entries).map((e) => [e.participant, e.name]));
    expect(names).toEqual({ [SELF]: undefined, [ANNA]: "Анна", [BORIS]: "Борис" });
  });

  it("without a call region the whole document is read", () => {
    page(`<ul>${tile(ANNA, "Анна")}</ul>`);
    const r = rig();
    const { pc } = r.join();
    pc.setState("connected");
    r.remote(pc, ANNA);
    expect(r.ofType("directory").flatMap((e) => e.entries)).toContainEqual({ participant: ANNA, name: "Анна" });
  });

  it("raw discord.voice for ops 5, 11 and 13 only, with ids and no credentials", () => {
    const r = rig();
    const { socket, pc } = r.join();
    pc.setState("connected");
    socket.deliver(text(frames.speaking));
    socket.deliver(text(frames.speakingOwn)); // no user_id: nothing
    socket.deliver(text(frames.connectedWithPadding));
    socket.deliver(text(frames.disconnected));
    socket.deliver(text(frames.heartbeatAck));
    socket.deliver(text(frames.flags));
    expect(r.ofType("raw").map((e) => [e.kind, e.data])).toEqual([
      ["discord.voice", { op: 5, user_id: ANNA, ssrc: 4002 }],
      ["discord.voice", { op: 11, user_id: ANNA }],
      ["discord.voice", { op: 11, user_id: BORIS }],
      ["discord.voice", { op: 13, user_id: ANNA }],
    ]);
  });

  it("raw seen before the session starts is sent at its start", () => {
    const r = rig();
    const { socket, pc } = r.join();
    socket.deliver(text(frames.speaking));
    expect(r.events).toEqual([]);
    pc.setState("connected");
    expect(r.ofType("raw").map((e) => e.data)).toEqual([{ op: 5, user_id: ANNA, ssrc: 4002 }]);
  });
});

describe("discord adapter: the call's lifetime", () => {
  it("url changes do not end the call", async () => {
    const r = rig();
    const { pc } = r.join();
    pc.setState("connected");
    history.pushState({}, "", "/channels/@me");
    history.pushState({}, "", "/channels/123/456");
    window.dispatchEvent(new Event("popstate"));
    await r.advance(30_000);
    expect(r.ends()).toEqual([]);
    expect(r.starts()).toHaveLength(1);
  });

  it("a voice channel switch is a new session", async () => {
    const r = rig();
    const first = r.join();
    first.pc.setState("connected");
    r.remote(first.pc, ANNA);
    first.pc.close();
    first.socket.close(1000, "");
    expect(r.ends()).toEqual([]); // 3 s to see whether a connection for the same channel follows
    const second = r.join(OTHER_CHANNEL); // the new identity ends the old call at once
    expect(r.ends()).toEqual([{ op: "end", reason: "left" }]);
    expect(r.notices).toEqual([]);
    second.pc.setState("connected");
    expect(r.starts().map((c) => c.meta?.meeting_code)).toEqual([CODE, `${SERVER}/${OTHER_CHANNEL}`]);
    r.remote(second.pc, BORIS, 4003);
    expect(r.participants().map((c) => `${c.stream}:${c.participant}`)).toEqual([`p0:${ANNA}`, `p0:${BORIS}`]);
    await r.advance(CONTINUE_MS * 3);
    expect(r.ends()).toHaveLength(1);
  });

  it("the old call's people and names do not leak into the new call", () => {
    page(`<ul>${tile(ANNA, "Анна")}</ul>`);
    const r = rig();
    const first = r.join();
    first.socket.deliver(text(frames.connected));
    first.pc.setState("connected");
    first.pc.close();
    first.socket.close(1000, "");
    const second = r.join(OTHER_CHANNEL);
    second.pc.setState("connected");
    const entries = r.ofType("directory").at(-1)!.entries;
    expect(entries).toEqual([{ participant: SELF, is_self: true }]);
  });

  it("a reconnect to the same channel within 3 s continues the session", async () => {
    const r = rig();
    const first = r.join();
    first.pc.setState("connected");
    r.remote(first.pc, ANNA);
    first.socket.serverClose(4015, "voice server crashed");
    first.pc.close();
    await r.advance(CONTINUE_MS - 1000);
    const socket = r.open();
    socket.send(text(frames.resume)); // a resume carries no channel: the identity of the first op 0 stays
    const pc = r.newPC();
    pc.setState("connected");
    r.remote(pc, ANNA, 4020);
    await r.advance(CONTINUE_MS * 3);
    expect(r.ends()).toEqual([]);
    expect(r.starts()).toHaveLength(1);
    expect(r.notices).toEqual([]);
    expect(r.stops()).toEqual(["p0"]); // the dead connection's stream
    expect(r.participants().map((c) => `${c.stream}:${c.participant}`)).toEqual([`p0:${ANNA}`, `p1:${ANNA}`]);
  });

  it("a new identify for the same channel also continues", async () => {
    const r = rig();
    const first = r.join();
    first.pc.setState("connected");
    first.pc.close();
    first.socket.close(1000, "");
    const second = r.join(CHANNEL);
    second.pc.setState("connected");
    await r.advance(CONTINUE_MS * 3);
    expect(r.ends()).toEqual([]);
    expect(r.starts()).toHaveLength(1);
  });

  it("no new connection within 3 s ends the call with left", async () => {
    const r = rig();
    const { socket, pc } = r.join();
    pc.setState("connected");
    socket.close(1000, "");
    pc.close();
    await r.advance(CONTINUE_MS - 1);
    expect(r.ends()).toEqual([]);
    await r.advance(1);
    expect(r.ends()).toEqual([{ op: "end", reason: "left" }]);
    expect(r.notices).toEqual([]);
  });

  it("a failed connection ends the call like a closed one", async () => {
    const r = rig();
    const { pc } = r.join();
    pc.setState("connected");
    pc.setState("failed");
    await r.advance(CONTINUE_MS);
    expect(r.ends()).toEqual([{ op: "end", reason: "left" }]);
  });

  it("a missed state event is caught by the poll", async () => {
    const r = rig();
    const { pc } = r.join();
    pc.setState("connected");
    pc.connectionState = "closed"; // no event
    await r.advance(1000 + CONTINUE_MS);
    expect(r.ends()).toEqual([{ op: "end", reason: "left" }]);
  });

  it("after the call a new call is a new session", async () => {
    const r = rig();
    const first = r.join();
    first.pc.setState("connected");
    first.socket.close(1000, "");
    first.pc.close();
    await r.advance(CONTINUE_MS);
    const second = r.join();
    second.pc.setState("connected");
    expect(r.starts()).toHaveLength(2);
  });

  it("pagehide ends with page_closed, once", () => {
    const r = rig();
    const { pc } = r.join();
    pc.setState("connected");
    r.win.dispatch("pagehide");
    r.win.dispatch("pagehide");
    expect(r.ends()).toEqual([{ op: "end", reason: "page_closed" }]);
  });

  it("a connection that never connected leaves no session behind", async () => {
    const r = rig();
    const { pc } = r.join();
    pc.close();
    await r.advance(CONTINUE_MS * 2);
    expect(r.calls).toEqual([]);
  });
});

describe("discord adapter: the microphone and the core hand-over", () => {
  it("a mic that was on before the session is recorded at its start, not before", async () => {
    const r = rig();
    const { pc } = r.join();
    pc.senders.push({ track: new FakeTrack("mic-1") });
    await r.advance(3000);
    expect(r.records()).toEqual([]); // no session yet: nothing is followed
    pc.setState("connected");
    expect(r.records().map((c) => `${c.kind}:${c.stream}`)).toEqual(["mic:mic"]);
  });

  it("follows the mic every second: a swap is mic2, no sender stops it", async () => {
    const r = rig();
    const { pc } = r.join();
    pc.setState("connected");
    pc.senders.push({ track: new FakeTrack("m1") });
    await r.advance(1000);
    pc.senders[0] = { track: new FakeTrack("m2") };
    await r.advance(1000);
    expect(r.records().map((c) => c.stream)).toEqual(["mic", "mic2"]);
    expect(r.stops()).toEqual(["mic"]);
  });

  it("waits for the core to finish closing the previous session, then starts the new one", async () => {
    let held = false;
    const r = rig((ctx) => ({
      ...ctx,
      sessionId: () => (held ? "discord-previous" : ctx.sessionId()),
      endSession: (reason) => {
        held = true; // the core is still stopping recorders
        ctx.endSession(reason);
      },
    }));
    const first = r.join();
    first.pc.setState("connected");
    first.pc.close();
    first.socket.close(1000, "");
    const second = r.join(OTHER_CHANNEL);
    second.pc.setState("connected");
    expect(held).toBe(true);
    await r.advance(300);
    expect(r.starts()).toHaveLength(1); // the old session would have been handed back
    held = false;
    await r.advance(150);
    expect(r.starts()).toHaveLength(2);
  });

  it("does not wait forever for a core that never lets go", async () => {
    const r = rig((ctx) => ({ ...ctx, sessionId: () => "discord-stuck" }));
    const first = r.join();
    first.pc.setState("connected");
    r.win.dispatch("pagehide");
    const second = r.join();
    second.pc.setState("connected");
    await r.advance(4000);
    expect(r.starts()).toHaveLength(1);
    await r.advance(1500);
    expect(r.starts()).toHaveLength(2);
  });
});

describe("discord adapter: go live and extra connections", () => {
  it("a second peer connection while the call's is live is ignored, noted once", () => {
    const r = rig();
    const { pc } = r.join();
    pc.setState("connected");
    const goLive = r.newPC();
    r.remote(goLive, ANNA, 5001);
    r.newPC();
    goLive.setState("connected");
    expect(r.participants()).toEqual([]);
    expect(r.ofType("raw").filter((e) => e.kind === "discord.extra_pc")).toHaveLength(1);
    goLive.setState("closed");
    expect(r.ends()).toEqual([]); // its closing is not the call's
  });

  it("a voice socket opened while the call socket is open is ignored", () => {
    const r = rig();
    const { socket, pc } = r.join();
    pc.setState("connected");
    const goLive = r.open("wss://c-sin02-9999.discord.media/?v=8");
    expect(Object.keys(goLive.listeners)).toEqual([]);
    goLive.send(text(identifyFor(OTHER_CHANNEL)));
    goLive.deliver(text(frames.connected));
    expect(r.ofType("directory").flatMap((e) => e.entries).map((e) => e.participant)).toEqual([SELF]);
    expect(r.ends()).toEqual([]);
    // the call socket is still the call's
    socket.deliver(text(frames.connected));
    expect(r.ofType("directory").at(-1)!.entries.map((e: { participant: string }) => e.participant)).toEqual([ANNA, BORIS]);
  });

  it("a resume that names another server is not the call's; one that names the same server is", () => {
    const r = rig();
    const { socket, pc } = r.join();
    pc.setState("connected");
    socket.serverClose(4015, "voice server crashed"); // the call socket is gone: the next one is a candidate
    const resume = (server: string): Frame => ({ op: 7, d: { server_id: server, session_id: "SESSION-NOT-REAL", token: "TOKEN-NOT-REAL", seq_ack: 3 } });

    const stranger = r.open();
    stranger.send(text(resume("999999999999999999")));
    const before = r.events.length;
    stranger.deliver(text(frames.connected));
    stranger.deliver(text(frames.speaking));
    expect(r.events).toHaveLength(before); // ignored: no directory, no raw
    expect(r.logs.some((l) => String(l[0]).includes("resume of another server"))).toBe(true);
    expect(JSON.stringify(r.logs)).not.toContain("NOT-REAL");

    const mine = r.open(); // the stranger still holds the call slot: this one is Go Live's
    expect(Object.keys(mine.listeners)).toEqual([]);
    stranger.close(1000, "");
    const again = r.open();
    again.send(text(resume(SERVER)));
    again.deliver(text(frames.connected));
    expect(r.ofType("directory").at(-1)!.entries.map((e: { participant: string }) => e.participant)).toEqual([ANNA, BORIS]);
  });

  it("other sockets are left alone", () => {
    const r = rig();
    const other = r.open("wss://gateway.discord.gg/?v=9&encoding=json");
    expect(Object.keys(other.listeners)).toEqual([]);
  });
});

describe("discord adapter: a socket the page closed but the browser has not finished closing", () => {
  /** The page closes the old voice socket and opens the new one; the old close event arrives later. */
  const slow = (socket: FakeWebSocket) => {
    socket.deferClose = true;
    return socket;
  };

  it("a channel switch is a new session even when the old close event comes after the new identify", () => {
    const r = rig();
    const first = r.join();
    slow(first.socket);
    first.pc.setState("connected");
    r.remote(first.pc, ANNA);
    first.pc.close();
    first.socket.close(1000, ""); // closing; no close event yet
    const second = r.join(OTHER_CHANNEL);
    expect(r.ends()).toEqual([{ op: "end", reason: "left" }]);
    second.pc.setState("connected");
    expect(r.starts().map((c) => c.meta?.meeting_code)).toEqual([CODE, `${SERVER}/${OTHER_CHANNEL}`]);
    second.socket.deliver(text(frames.connected)); // the new socket is tapped: its op 11 is read
    expect(r.ofType("directory").at(-1)!.entries.map((e: { participant: string }) => e.participant)).toEqual([ANNA, BORIS]);
    first.socket.finishClose(); // the old close event, at last
    expect(r.ends()).toHaveLength(1);
    expect(r.notices).toEqual([]);
  });

  it("the late close event of the old socket neither frees the new call socket nor hides a drop of it", async () => {
    const r = rig();
    const first = r.join();
    slow(first.socket);
    first.pc.setState("connected");
    first.pc.close();
    first.socket.close(1000, "");
    const second = r.join(CHANNEL); // a reconnect to the same channel
    second.pc.setState("connected");
    first.socket.finishClose();
    const goLive = r.open("wss://c-sin02-9999.discord.media/?v=8"); // the call socket is still second's: this is Go Live
    expect(Object.keys(goLive.listeners)).toEqual([]);
    second.socket.serverClose(4014, "disconnected");
    second.pc.close();
    await r.advance(CONTINUE_MS);
    expect(r.starts()).toHaveLength(1);
    expect(r.notices).toEqual([{ kind: "discord_dropped", code: 4014 }]);
  });

  it("what a closing socket still delivers is not the call's", () => {
    const r = rig();
    const { socket, pc } = r.join();
    slow(socket);
    pc.setState("connected");
    socket.close(1000, "");
    const before = r.events.length;
    socket.deliver(text(frames.connected));
    expect(r.events).toHaveLength(before);
  });
});

describe("discord adapter: a dropped call", () => {
  it("server-closed socket then pc closed ends left and posts discord_dropped with the code, after the end", async () => {
    const order: string[] = [];
    const r = rig((ctx) => ({
      ...ctx,
      endSession: (reason) => {
        order.push(`end:${reason}`);
        ctx.endSession(reason);
      },
      notice: (kind, code) => {
        order.push(`notice:${kind}:${code}`);
        ctx.notice(kind, code);
      },
    }));
    const { socket, pc } = r.join();
    pc.setState("connected");
    socket.serverClose(4014, "disconnected");
    pc.close();
    await r.advance(CONTINUE_MS);
    expect(order).toEqual(["end:left", "notice:discord_dropped:4014"]);
    expect(r.notices).toEqual([{ kind: "discord_dropped", code: 4014 }]);
  });

  it("the pc closing first and the socket after still reports the drop", async () => {
    const r = rig();
    const { socket, pc } = r.join();
    pc.setState("connected");
    pc.close();
    await r.advance(1000);
    socket.serverClose(4006, "session no longer valid");
    await r.advance(CONTINUE_MS);
    expect(r.notices).toEqual([{ kind: "discord_dropped", code: 4006 }]);
  });

  it("a page-closed socket posts no notice", async () => {
    const r = rig();
    const { socket, pc } = r.join();
    pc.setState("connected");
    socket.close(1000, "leaving");
    pc.close();
    await r.advance(CONTINUE_MS);
    expect(r.ends()).toEqual([{ op: "end", reason: "left" }]);
    expect(r.notices).toEqual([]);
  });

  it("a server close the call survives (reconnect) posts no notice", async () => {
    const r = rig();
    const { socket, pc } = r.join();
    pc.setState("connected");
    socket.serverClose(4015, "voice server crashed");
    const again = r.open();
    again.send(text(frames.resume));
    await r.advance(CONTINUE_MS * 3);
    expect(r.ends()).toEqual([]);
    expect(r.notices).toEqual([]);
  });
});

describe("discord adapter: read-only and safe", () => {
  it("never touches transform or createEncodedStreams", () => {
    const touched: string[] = [];
    const spy = (name: string) => ({
      get: () => {
        touched.push(`get ${name}`);
        return undefined;
      },
      set: () => void touched.push(`set ${name}`),
      configurable: true,
    });
    Object.defineProperty(FakeReceiver.prototype, "transform", spy("receiver.transform"));
    Object.defineProperty(FakeReceiver.prototype, "createEncodedStreams", spy("receiver.createEncodedStreams"));
    try {
      const r = rig();
      const { pc } = r.join();
      const sender = { track: new FakeTrack("mic-1") } as Record<string, unknown>;
      Object.defineProperty(sender, "transform", spy("sender.transform"));
      Object.defineProperty(sender, "createEncodedStreams", spy("sender.createEncodedStreams"));
      pc.senders.push(sender as { track: FakeTrack });
      pc.setState("connected");
      r.remote(pc, ANNA);
      pc.close();
      expect(touched).toEqual([]);
    } finally {
      delete (FakeReceiver.prototype as unknown as Record<string, unknown>).transform;
      delete (FakeReceiver.prototype as unknown as Record<string, unknown>).createEncodedStreams;
    }
  });

  it("defines none of the client-mod globals", () => {
    const r = rig();
    const { pc } = r.join();
    pc.setState("connected");
    r.remote(pc, ANNA);
    for (const name of ["jQuery", "$", "BetterDiscord", "BdApi", "rambox", "Vencord", "VencordNative"]) {
      expect(name in globalThis, name).toBe(false);
    }
  });

  it("token and session_id appear in no event and no log", async () => {
    const r = rig();
    const first = r.join();
    first.socket.deliver(text(frames.connected));
    first.pc.setState("connected");
    r.remote(first.pc, ANNA);
    first.socket.serverClose(4015, "x");
    first.pc.close();
    const again = r.open();
    again.send(text(frames.resume));
    const pc = r.newPC();
    pc.setState("connected");
    await r.advance(CONTINUE_MS * 3);
    r.win.dispatch("pagehide");
    const all = JSON.stringify([r.events, r.calls.map((c) => c.meta), r.logs, r.notices]);
    expect(all).not.toContain("TOKEN-NOT-REAL");
    expect(all).not.toContain("SESSION-NOT-REAL");
    expect(all).not.toContain("token");
    expect(all).not.toContain("session_id");
  });

  it("malformed frames never throw into the page and emit nothing", () => {
    const r = rig();
    const { socket, pc } = r.join();
    pc.setState("connected");
    const before = r.events.length;
    const junk = ["not json", "[]", "5", "null", '{"op": "x"}', '{"op": 11, "d": {"user_ids": "x"}}', new ArrayBuffer(8), 42, undefined];
    for (const data of junk) {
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
    const { socket, pc } = r.join();
    expect(() => pc.setState("connected")).not.toThrow();
    expect(() => socket.deliver(text(frames.connected))).not.toThrow();
    expect(() => socket.deliver(text(frames.connected))).not.toThrow();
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
    const { pc } = r.join();
    expect(() => r.remote(pc, ANNA)).not.toThrow();
    expect(r.logs.some((l) => String(l[0]).includes("track"))).toBe(true);
  });

  it("a window without WebSocket still records the call", () => {
    const r = rig();
    r.win.WebSocket = undefined;
    const pc = r.newPC();
    pc.setState("connected");
    r.remote(pc, ANNA);
    expect(r.starts()).toHaveLength(1);
    expect(r.participants()).toHaveLength(1);
  });
});

describe("discord adapter with the real core and relay", () => {
  function setup() {
    const win = new FakeWindow();
    Object.assign(win, {
      location: { hostname: "discord.com", pathname: `/channels/${SERVER}/${CHANNEL}`, href: `https://discord.com/channels/${SERVER}/${CHANNEL}` },
      WebSocket: FakeWebSocket,
    });
    win.RTCPeerConnection = FakePC as unknown as typeof RTCPeerConnection; // the core hooks this class
    const runtime = new FakeRuntime();
    runtime.config = { paired: true, platforms: { discord: { enabled: true, start: "always" } }, exclude: [] };
    const relay = new Relay({ win, runtime, log: () => undefined });
    const recorders = new FakeRecorders();
    const core = new Core({
      win,
      adapters: [createDiscordAdapter({ win: win as never, document, log: () => undefined })],
      recorders: () => recorders,
      log: () => undefined,
    });
    relay.start();
    core.start();
    const Socket = (win as unknown as { WebSocket: new (url: string) => FakeWebSocket }).WebSocket;
    const newPC = () => new win.RTCPeerConnection() as unknown as FakePC;
    const events = () => runtime.forwarded.flatMap((m) => (m.kind === "events" ? m.events : []));
    return { win, runtime, recorders, Socket, newPC, events };
  }

  it("through Core and Relay: allow, per-user streams with their participant ids, chunks, end", async () => {
    page(`<ul>${tile(ANNA, "Анна")}</ul>`);
    const s = setup();
    const socket = new s.Socket(VOICE);
    socket.send(text(identifyFor(CHANNEL)));
    const pc = s.newPC();
    pc.setState("connected");
    pc.addRemoteTrack("a1", "0", "audio", [stream(ANNA)]);
    await vi.advanceTimersByTimeAsync(0);
    s.recorders.chunk(0);
    await vi.advanceTimersByTimeAsync(TITLE_WAIT_MS);

    const events = s.events();
    expect(events.find((e) => e.type === "session_start")).toMatchObject({ platform: "discord", meeting_code: CODE });
    expect(events.find((e) => e.type === "stream_added")).toMatchObject({ stream: "p0", kind: "participant", participant: ANNA });
    const entries = events.flatMap((e) => (e.type === "directory" ? e.entries : []));
    expect(entries).toContainEqual({ participant: ANNA, name: "Анна" });
    expect(s.runtime.forwarded.some((m) => m.kind === "chunk")).toBe(true);
    expect(JSON.stringify(s.runtime.forwarded)).not.toContain("NOT-REAL");

    s.win.fire("pagehide");
    await vi.advanceTimersByTimeAsync(2000);
    expect(s.runtime.eventTypes.filter((t) => t === "session_end")).toEqual(["session_end"]);
  });

  it("a channel switch through Core and Relay ends the first call and starts the second", async () => {
    const s = setup();
    const first = new s.Socket(VOICE);
    first.send(text(identifyFor(CHANNEL)));
    const pc1 = s.newPC();
    pc1.setState("connected");
    pc1.addRemoteTrack("a1", "0", "audio", [stream(ANNA)]);
    await vi.advanceTimersByTimeAsync(0);
    s.recorders.chunk(0);

    pc1.close();
    first.close(1000, "");
    const second = new s.Socket(VOICE);
    second.send(text(identifyFor(OTHER_CHANNEL)));
    const pc2 = s.newPC();
    pc2.setState("connected");
    pc2.addRemoteTrack("b1", "0", "audio", [stream(BORIS, 4003)]);
    await vi.advanceTimersByTimeAsync(TITLE_WAIT_MS * 2);

    const events = s.events();
    expect(events.filter((e) => e.type === "session_start").map((e) => (e as { meeting_code?: string }).meeting_code)).toEqual([
      CODE,
      `${SERVER}/${OTHER_CHANNEL}`,
    ]);
    expect(events.filter((e) => e.type === "session_end").map((e) => (e as { reason?: string }).reason)).toEqual(["left"]);
    expect(events.filter((e) => e.type === "stream_added").map((e) => (e as { participant?: string }).participant)).toEqual([ANNA, BORIS]);
  });
});
