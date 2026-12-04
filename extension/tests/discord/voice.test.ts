import { describe, expect, it } from "vitest";
import {
  DISCORD_HOSTS,
  connectedOf,
  disconnectedOf,
  identityOf,
  isVoiceUrl,
  meetingCode,
  parseVoiceFrame,
  resumeOf,
  speakingOf,
  userOfStreamId,
  type VoiceFrame,
} from "../../src/page/adapters/discord/voice";
import fixture from "../fixtures/discord/voice.json";

const frames = fixture as unknown as Record<string, unknown>;
const frame = (name: string): VoiceFrame => {
  const f = parseVoiceFrame(JSON.stringify(frames[name]));
  if (!f) throw new Error(`fixture ${name} did not parse`);
  return f;
};

describe("constants", () => {
  it("hosts", () => {
    expect(DISCORD_HOSTS).toEqual(["discord.com", "ptb.discord.com", "canary.discord.com"]);
  });
});

describe("isVoiceUrl", () => {
  it("matches voice gateway hosts only", () => {
    expect(isVoiceUrl("wss://c-bkk01-1234.discord.media:443/?v=8")).toBe(true);
    expect(isVoiceUrl("wss://rtc-region.DISCORD.MEDIA/")).toBe(true);
    expect(isVoiceUrl("wss://gateway.discord.gg/?v=9&encoding=json")).toBe(false);
    expect(isVoiceUrl("wss://discord.media.example.com/")).toBe(false);
    expect(isVoiceUrl("wss://evil.com/?x=.discord.media")).toBe(false);
    expect(isVoiceUrl("not a url")).toBe(false);
  });
});

describe("parseVoiceFrame", () => {
  it("text frames give op and payload", () => {
    expect(frame("hello")).toEqual({ op: 8, d: { v: 8, heartbeat_interval: 13750 } });
    expect(frame("ready").op).toBe(2);
    expect(frame("sessionDescription").op).toBe(4);
    expect(frame("flags")).toEqual({ op: 18, d: { user_id: "444444444444444444", flags: 2 } });
  });

  it("a non-object d becomes an empty payload", () => {
    expect(frame("heartbeatAck")).toEqual({ op: 6, d: {} });
    expect(parseVoiceFrame('{"op":3}')).toEqual({ op: 3, d: {} });
  });

  it("non-JSON, arrays, and envelopes without an integer op give null", () => {
    expect(parseVoiceFrame("not json")).toBeNull();
    expect(parseVoiceFrame("[1,2]")).toBeNull();
    expect(parseVoiceFrame("null")).toBeNull();
    expect(parseVoiceFrame('{"d":{}}')).toBeNull();
    expect(parseVoiceFrame('{"op":"5","d":{}}')).toBeNull();
    expect(parseVoiceFrame('{"op":-1,"d":{}}')).toBeNull();
  });

  it("binary frames give null", () => {
    const bytes = new Uint8Array((frames.binaryMarkers as { bytes: number[] }).bytes);
    expect(parseVoiceFrame(bytes.buffer)).toBeNull();
    expect(parseVoiceFrame(bytes)).toBeNull();
    expect(parseVoiceFrame(new Blob([bytes]))).toBeNull();
    expect(parseVoiceFrame(undefined)).toBeNull();
  });
});

describe("identityOf", () => {
  it("client op 0 gives server, channel and user", () => {
    expect(identityOf(frame("identify"))).toEqual({
      serverId: "111111111111111111",
      channelId: "222222222222222222",
      userId: "333333333333333333",
    });
  });

  it("op 7 (Resume has no channel or user) gives null", () => {
    expect(identityOf(frame("resume"))).toBeNull();
  });

  it("padding ids (default, empty, {uuid}) give null", () => {
    expect(identityOf(frame("identifyPaddingServer"))).toBeNull();
    expect(identityOf(frame("identifyPaddingChannel"))).toBeNull();
    expect(identityOf(frame("identifyPaddingUuid"))).toBeNull();
  });

  it("a padding user id is dropped, the call stays identified", () => {
    expect(identityOf(frame("identifyPaddingUser"))).toEqual({
      serverId: "111111111111111111",
      channelId: "222222222222222222",
    });
  });

  it("other ops give null", () => {
    expect(identityOf(frame("hello"))).toBeNull();
    expect(identityOf(frame("speaking"))).toBeNull();
  });

  it("never carries token or session_id", () => {
    for (const name of ["identify", "identifyDm", "identifyPaddingUser"]) {
      const id = identityOf(frame(name));
      expect(id).not.toBeNull();
      const keys = Object.keys(id as object);
      expect(keys.every((k) => ["serverId", "channelId", "userId"].includes(k))).toBe(true);
      expect(JSON.stringify(id)).not.toMatch(/NOT-REAL/);
    }
  });
});

describe("resumeOf", () => {
  it("client op 7 gives its server_id", () => {
    expect(resumeOf(frame("resume"))).toBe("111111111111111111");
  });

  it("a padding server_id and other ops give null", () => {
    expect(resumeOf(frame("resumePaddingServer"))).toBeNull();
    expect(resumeOf(frame("identify"))).toBeNull();
    expect(resumeOf(frame("hello"))).toBeNull();
  });

  it("never carries token, session_id or seq_ack", () => {
    const id = resumeOf(frame("resume"));
    expect(typeof id).toBe("string");
    expect(JSON.stringify(id)).not.toMatch(/NOT-REAL/);
    expect(id).toMatch(/^\d+$/);
  });
});

describe("speakingOf", () => {
  it("op 5 gives user, ssrc and flags", () => {
    expect(speakingOf(frame("speaking"))).toEqual({ userId: "444444444444444444", ssrc: 4002, speaking: 1 });
    expect(speakingOf(frame("speakingOff"))).toEqual({ userId: "444444444444444444", ssrc: 4002, speaking: 0 });
  });

  it("the client's own frame, bad ids and bad ssrc give null", () => {
    expect(speakingOf(frame("speakingOwn"))).toBeNull();
    expect(speakingOf(frame("speakingBadUser"))).toBeNull();
    expect(speakingOf(frame("speakingBadSsrc"))).toBeNull();
  });

  it("other ops give null", () => {
    expect(speakingOf(frame("connected"))).toBeNull();
  });
});

describe("connectedOf / disconnectedOf", () => {
  it("op 11 lists user ids", () => {
    expect(connectedOf(frame("connected"))).toEqual(["333333333333333333", "444444444444444444", "555555555555555555"]);
  });

  it("op 11 drops padding entries; no list gives null", () => {
    expect(connectedOf(frame("connectedWithPadding"))).toEqual(["444444444444444444", "555555555555555555"]);
    expect(connectedOf(frame("connectedNoList"))).toBeNull();
    expect(connectedOf(frame("disconnected"))).toBeNull();
  });

  it("op 13 gives the user id", () => {
    expect(disconnectedOf(frame("disconnected"))).toBe("444444444444444444");
    expect(disconnectedOf(frame("disconnectedBad"))).toBeNull();
    expect(disconnectedOf(frame("connected"))).toBeNull();
  });
});

describe("userOfStreamId", () => {
  it("<userId>-<ssrc>", () => {
    expect(userOfStreamId("444444444444444444-4002")).toEqual({ userId: "444444444444444444", ssrc: 4002 });
  });

  it("anything else gives null", () => {
    for (const id of ["", "default", "4444-4002", "444444444444444444", "444444444444444444-", "444444444444444444-x", "a-1", "{uuid}-5"]) {
      expect(userOfStreamId(id)).toBeNull();
    }
  });
});

describe("meetingCode", () => {
  it("server calls use server/channel", () => {
    expect(meetingCode({ serverId: "111111111111111111", channelId: "222222222222222222" })).toBe("111111111111111111/222222222222222222");
  });

  it("DM and group calls (server id equals channel id) use @me/channel", () => {
    expect(meetingCode({ serverId: "222222222222222222", channelId: "222222222222222222", userId: "333333333333333333" })).toBe(
      "@me/222222222222222222",
    );
  });
});
