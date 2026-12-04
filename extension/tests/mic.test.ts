import { describe, expect, it, vi } from "vitest";
import { MicFollower, senderAudioTrack } from "../src/page/adapters/common/mic";
import { FakePC, FakeTrack, fakeCtx } from "./fakes";

const asTrack = (track: FakeTrack) => track as unknown as MediaStreamTrack;

function setup() {
  const nowRef = { t: 1_000 };
  const rig = fakeCtx(nowRef);
  const mic = new MicFollower(rig.ctx);
  return { ...rig, mic };
}
const records = (calls: { op: string; stream?: string }[]) => calls.filter((c) => c.op === "record").map((c) => c.stream);
const stops = (calls: { op: string; stream?: string }[]) => calls.filter((c) => c.op === "stop").map((c) => c.stream);

describe("MicFollower", () => {
  it('first track is "mic", a new track is "mic2" and stops "mic"', () => {
    const { mic, calls } = setup();
    const a = new FakeTrack("a");
    mic.follow(asTrack(a));
    expect(mic.current).toBe("mic");
    mic.follow(asTrack(a)); // the same track: nothing new
    expect(records(calls)).toEqual(["mic"]);
    mic.follow(asTrack(new FakeTrack("b")));
    expect(stops(calls)).toEqual(["mic"]);
    expect(records(calls)).toEqual(["mic", "mic2"]);
    expect(mic.current).toBe("mic2");
    expect(calls.filter((c) => c.op === "record").every((c) => (c as { kind?: string }).kind === "mic")).toBe(true);
  });

  it("null stops and everHad stays true", () => {
    const { mic, calls } = setup();
    expect(mic.everHad).toBe(false);
    mic.follow(null); // nothing to stop yet
    expect(stops(calls)).toEqual([]);
    const a = new FakeTrack("a");
    mic.follow(asTrack(a));
    expect(mic.everHad).toBe(true);
    mic.follow(null);
    expect(stops(calls)).toEqual(["mic"]);
    expect(mic.current).toBeNull();
    expect(mic.everHad).toBe(true);
    mic.follow(null);
    expect(stops(calls)).toEqual(["mic"]); // stopped once
    mic.follow(asTrack(a)); // coming back is a new stream
    expect(records(calls)).toEqual(["mic", "mic2"]);
  });

  it("reset starts names over", () => {
    const { mic, calls } = setup();
    mic.follow(asTrack(new FakeTrack("a")));
    mic.follow(asTrack(new FakeTrack("b")));
    mic.reset();
    expect(mic.current).toBeNull();
    expect(mic.everHad).toBe(false);
    expect(stops(calls)).toEqual(["mic"]); // reset itself stops nothing: the core closes the old session's recorders
    mic.follow(asTrack(new FakeTrack("c")));
    expect(records(calls)).toEqual(["mic", "mic2", "mic"]);
  });

  it("a mic that was on before the session is recorded", () => {
    const { mic, calls } = setup();
    mic.follow(asTrack(new FakeTrack("old-call")));
    mic.reset(); // the new session starts
    const already = new FakeTrack("already-on");
    mic.follow(asTrack(already)); // the adapter follows the mic that is already there when the session begins
    expect(records(calls)).toEqual(["mic", "mic"]);
    expect(mic.current).toBe("mic");
    expect(calls.filter((c) => c.op === "record").at(-1)).toMatchObject({ stream: "mic", kind: "mic", track: already });
  });
});

describe("senderAudioTrack", () => {
  const pcOf = (...tracks: (FakeTrack | null)[]) => {
    const pc = new FakePC();
    pc.senders = tracks.map((track) => ({ track }));
    return pc as unknown as RTCPeerConnection;
  };

  it("finds the live audio sender and reports a throwing getSenders", () => {
    const report = vi.fn();
    const ended = new FakeTrack("ended");
    ended.end();
    const video = new FakeTrack("v", "video");
    const live = new FakeTrack("live");
    expect(senderAudioTrack([pcOf(null, video, ended, live)], report)).toBe(live);
    expect(senderAudioTrack([pcOf(null, video, ended)], report)).toBeNull();
    expect(senderAudioTrack([], report)).toBeNull();
    expect(report).not.toHaveBeenCalled();

    const broken = new FakePC();
    broken.getSenders = () => {
      throw new Error("pc gone");
    };
    // a broken connection is reported and skipped; the next one still counts
    expect(senderAudioTrack([broken as unknown as RTCPeerConnection, pcOf(live)], report)).toBe(live);
    expect(report).toHaveBeenCalledWith("mic", expect.any(Error));
  });
});
