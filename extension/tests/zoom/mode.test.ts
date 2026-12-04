import { describe, expect, it } from "vitest";
import { Emitter } from "../fakes";
import { ModeTracker, RT_CHANNEL, WASM_AUDIO_CHANNEL, WASM_ENERGY_MS, hookDataChannels } from "../../src/page/adapters/zoom/mode";

const none = { webrtc1: 0, webrtc2: 0 };

describe("constants", () => {
  it("the probe's channel and the desk-research channel", () => {
    expect(WASM_AUDIO_CHANNEL.test("ZoomWebclientAudioDataChannel")).toBe(true);
    expect(WASM_AUDIO_CHANNEL.test("ZoomWebclientAudioDataChannel2")).toBe(false);
    expect(RT_CHANNEL).toBe("rt_channel");
    expect(WASM_ENERGY_MS).toBe(3000);
  });
});

describe("ModeTracker", () => {
  it("starts unknown", () => {
    expect(new ModeTracker().mode).toBe("unknown");
  });

  it("per-user tracks decide the mode", () => {
    const m = new ModeTracker();
    m.userTracks({ webrtc1: 0, webrtc2: 2 }, 0);
    expect(m.mode).toBe("webrtc2");
    m.userTracks({ webrtc1: 1, webrtc2: 2 }, 1);
    expect(m.mode).toBe("webrtc1");
  });

  it("rt_channel means webrtc2 before any track", () => {
    const m = new ModeTracker();
    m.dataChannel("chat", 0);
    expect(m.mode).toBe("unknown");
    m.dataChannel(RT_CHANNEL, 1);
    expect(m.mode).toBe("webrtc2");
  });

  it("the probe's audio channel means wasm", () => {
    const m = new ModeTracker();
    m.dataChannel("ZoomWebclientAudioDataChannel", 0);
    expect(m.mode).toBe("wasm");
  });

  it("playback energy for 3 s with no per-user track means wasm", () => {
    const m = new ModeTracker();
    m.playbackEnergy(true, 0);
    m.playbackEnergy(true, 1000);
    expect(m.mode).toBe("unknown");
    m.playbackEnergy(true, 2999);
    expect(m.mode).toBe("unknown");
    m.playbackEnergy(true, 3000);
    expect(m.mode).toBe("wasm");
  });

  it("energy counts only while the gate is open, in total", () => {
    const m = new ModeTracker();
    m.playbackEnergy(true, 0);
    m.playbackEnergy(false, 2000); // 2 s open
    m.playbackEnergy(false, 9000); // closed time does not count
    expect(m.mode).toBe("unknown");
    m.playbackEnergy(true, 9000);
    m.playbackEnergy(true, 10000); // 1 s more: 3 s in total
    expect(m.mode).toBe("wasm");
  });

  it("energy while per-user tracks are live does not count", () => {
    const m = new ModeTracker();
    m.userTracks({ webrtc1: 1, webrtc2: 0 }, 0);
    m.playbackEnergy(true, 0);
    m.playbackEnergy(true, 10_000);
    expect(m.mode).toBe("webrtc1");
    m.userTracks(none, 10_000);
    m.playbackEnergy(true, 10_001);
    expect(m.mode).toBe("webrtc1"); // the accumulator restarted with the last WebRTC evidence
  });

  it("energy since the last WebRTC evidence: an rt_channel restarts the count", () => {
    const m = new ModeTracker();
    m.playbackEnergy(true, 0);
    m.playbackEnergy(true, 2500);
    m.dataChannel(RT_CHANNEL, 2500);
    m.playbackEnergy(true, 4000); // 1.5 s since the rt_channel
    expect(m.mode).toBe("webrtc2");
    m.playbackEnergy(true, 5500); // 3 s since it
    expect(m.mode).toBe("wasm");
  });

  it("failover: webrtc1 tracks end, then the wasm channel appears → wasm", () => {
    const m = new ModeTracker();
    m.userTracks({ webrtc1: 3, webrtc2: 0 }, 0);
    expect(m.mode).toBe("webrtc1");
    m.userTracks(none, 5000);
    expect(m.mode).toBe("webrtc1"); // a gap is not a switch
    m.dataChannel("ZoomWebclientAudioDataChannel", 5100);
    expect(m.mode).toBe("wasm");
  });

  it("failover without any channel: the playback energy turns it into wasm", () => {
    const m = new ModeTracker();
    m.userTracks({ webrtc1: 2, webrtc2: 0 }, 0);
    m.userTracks(none, 1000);
    m.playbackEnergy(true, 1000);
    m.playbackEnergy(true, 4000);
    expect(m.mode).toBe("wasm");
  });

  it("a wasm channel while per-user tracks are live does not switch", () => {
    const m = new ModeTracker();
    m.userTracks({ webrtc1: 1, webrtc2: 0 }, 0);
    m.dataChannel("ZoomWebclientAudioDataChannel", 1);
    expect(m.mode).toBe("webrtc1");
    m.userTracks({ webrtc1: 1, webrtc2: 0 }, 2);
    m.userTracks(none, 3);
    expect(m.mode).toBe("webrtc1"); // the tracks were seen after the channel
  });
});

class FakeProto {
  created: unknown[][] = [];
  next: unknown = { label: "x" };
  error: Error | null = null;
  createDataChannel(...args: unknown[]): unknown {
    this.created.push(args);
    if (this.error) throw this.error;
    return this.next;
  }
}

describe("hookDataChannels", () => {
  const setup = () => {
    const win = { RTCPeerConnection: { prototype: new FakeProto() as object } };
    const seen: [string, unknown][] = [];
    const logs: unknown[][] = [];
    hookDataChannels(win, (label, channel) => void seen.push([label, channel]), (...a) => void logs.push(a));
    return { proto: win.RTCPeerConnection.prototype as FakeProto, seen, logs, win };
  };

  it("returns the page's channel and tells us its label", () => {
    const { proto, seen } = setup();
    const channel = new Emitter();
    proto.next = channel;
    const options = { ordered: true };
    expect(proto.createDataChannel("rt_channel", options)).toBe(channel);
    expect(proto.created).toEqual([["rt_channel", options]]);
    expect(seen).toEqual([["rt_channel", channel]]);
  });

  it("rethrows the page's error and reports nothing", () => {
    const { proto, seen } = setup();
    const boom = new Error("InvalidStateError");
    proto.error = boom;
    expect(() => proto.createDataChannel("x")).toThrow(boom);
    expect(seen).toEqual([]);
  });

  it("a failing callback is logged and does not reach the page", () => {
    const win = { RTCPeerConnection: { prototype: new FakeProto() as object } };
    const logs: unknown[][] = [];
    hookDataChannels(win, () => { throw new Error("tap broke"); }, (...a) => void logs.push(a));
    const proto = win.RTCPeerConnection.prototype as FakeProto;
    expect(proto.createDataChannel("a")).toBe(proto.next);
    expect(logs.length).toBe(1);
  });

  it("is installed once per window, and a window without the class is left alone", () => {
    const win = { RTCPeerConnection: { prototype: new FakeProto() as object } };
    const first: string[] = [];
    const second: string[] = [];
    hookDataChannels(win, (l) => void first.push(l), () => {});
    const wrapped = (win.RTCPeerConnection.prototype as FakeProto).createDataChannel;
    hookDataChannels(win, (l) => void second.push(l), () => {});
    expect((win.RTCPeerConnection.prototype as FakeProto).createDataChannel).toBe(wrapped);
    (win.RTCPeerConnection.prototype as FakeProto).createDataChannel("z");
    expect(first).toEqual(["z"]);
    expect(second).toEqual(["z"]);
    expect(() => hookDataChannels({}, () => {}, () => {})).not.toThrow();
  });
});
