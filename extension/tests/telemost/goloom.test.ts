import { describe, expect, it } from "vitest";
import {
  TELEMOST_HOSTS,
  TELEMOST_MIX,
  isGoloomUrl,
  isLeave,
  parseGoloom,
  roomOf,
  rosterOf,
  selfOf,
  slotCountOf,
  speakingOf,
  type GoloomMessage,
} from "../../src/page/adapters/telemost/goloom";
import fixture from "../fixtures/telemost/goloom.json";

const frames = fixture as unknown as Record<string, unknown>;
const frame = (name: string): string => JSON.stringify(frames[name]);
const msg = (name: string): GoloomMessage => {
  const m = parseGoloom(frame(name));
  if (!m) throw new Error(`fixture ${name} did not parse`);
  return m;
};

describe("constants", () => {
  it("hosts and mix spec", () => {
    expect(TELEMOST_HOSTS).toEqual(["telemost.yandex.ru", "telemost.360.yandex.ru"]);
    expect(TELEMOST_MIX).toEqual({ signal: "multi", on_lag_ms: 350, off_lag_ms: 1200 });
  });
});

describe("parseGoloom", () => {
  it("envelope kind is the key next to uid", () => {
    expect(msg("ack").kind).toBe("ack");
    expect(msg("slotsConfig").kind).toBe("slotsConfig");
    expect(msg("leaveRoom")).toEqual({ kind: "leaveRoom", body: {} });
  });

  it("non-JSON, binary and arrays give null", () => {
    expect(parseGoloom("not json")).toBeNull();
    expect(parseGoloom(new ArrayBuffer(8))).toBeNull();
    expect(parseGoloom(new Uint8Array([1, 2]))).toBeNull();
    expect(parseGoloom(null)).toBeNull();
    expect(parseGoloom("[1,2]")).toBeNull();
    expect(parseGoloom('"text"')).toBeNull();
    expect(parseGoloom('{"uid":"x"}')).toBeNull();
    expect(parseGoloom('{"uid":"x","ack":"flat"}')).toBeNull();
  });
});

describe("rosterOf", () => {
  it("roster snapshot, upsert and remove", () => {
    expect(rosterOf(msg("updateDescription"))).toEqual({
      upsert: [{ id: "p-anna", name: "Анна" }, { id: "p-boris", name: "Борис" }, { id: "p-noname" }],
      remove: [],
    });
    expect(rosterOf(msg("upsertDescription"))).toEqual({ upsert: [{ id: "p-vera", name: "Вера" }], remove: [] });
    expect(rosterOf(msg("removeDescription"))).toEqual({ upsert: [], remove: ["p-anna", "p-vera"] });
  });

  it("other kinds and odd shapes", () => {
    expect(rosterOf(msg("ack"))).toBeNull();
    expect(rosterOf({ kind: "updateDescription", body: { description: "x" } })).toEqual({ upsert: [], remove: [] });
    expect(rosterOf({ kind: "removeDescription", body: { descriptionId: [1, "a", ""] } })).toEqual({ upsert: [], remove: ["a"] });
  });
});

describe("speakingOf", () => {
  it("slot vad set from participant and participantVideoByMid slots, sorted and unique", () => {
    expect(speakingOf(msg("slotsConfig"))).toEqual(["p-anna", "p-boris"]);
  });

  it("screen-share and selfView slots never count", () => {
    const only: GoloomMessage = {
      kind: "slotsConfig",
      body: {
        slots: [
          { selfView: {}, vad: true },
          { participantScreenSharingByMid: { participantId: "p-boris", mid: "video_AB" }, vad: true },
        ],
      },
    };
    expect(speakingOf(only)).toEqual([]);
  });

  it("vad false or missing is silent", () => {
    expect(speakingOf(msg("slotsConfigSilent"))).toEqual([]);
  });

  it("null for other kinds, empty for odd shapes", () => {
    expect(speakingOf(msg("vadActivity"))).toBeNull();
    expect(speakingOf({ kind: "slotsConfig", body: {} })).toEqual([]);
    expect(speakingOf({ kind: "slotsConfig", body: { slots: [null, 3, "x", {}] } })).toEqual([]);
  });
});

describe("slotCountOf", () => {
  it("counts every slot of a slotsConfig, null for other kinds", () => {
    expect(slotCountOf(msg("slotsConfig"))).toBe(8);
    expect(slotCountOf(msg("slotsConfigSilent"))).toBe(3);
    expect(slotCountOf({ kind: "slotsConfig", body: {} })).toBe(0);
    expect(slotCountOf(msg("ack"))).toBeNull();
  });
});

describe("selfOf", () => {
  it("hello gives id and name and nothing else", () => {
    const self = selfOf(msg("hello"));
    expect(self).toEqual({ id: "11111111-aaaa-4000-8000-000000000001", name: "Ведущий" });
    expect(Object.keys(self!).sort()).toEqual(["id", "name"]);
    const text = JSON.stringify(self);
    expect(text).not.toContain("FIXTURE-CREDENTIALS");
    expect(text).not.toContain("FIXTURE-SESSION-SECRET");
  });

  it("no id or other kind gives null; missing name is omitted", () => {
    expect(selfOf({ kind: "hello", body: { participantMeta: { name: "Анна" } } })).toBeNull();
    expect(selfOf({ kind: "hello", body: { participantId: "p-x" } })).toEqual({ id: "p-x" });
    expect(selfOf(msg("ack"))).toBeNull();
  });
});

describe("isLeave", () => {
  it("leaveRoom detected", () => {
    expect(isLeave(msg("leaveRoom"))).toBe(true);
    expect(isLeave(msg("hello"))).toBe(false);
  });
});

describe("roomOf", () => {
  it("takes the digits of /private-join/<id>", () => {
    expect(roomOf("/private-join/12345678901234")).toBe("12345678901234");
    expect(roomOf("/private-join/12345678901234/")).toBe("12345678901234");
    expect(roomOf("/j/1")).toBe("");
    expect(roomOf("/")).toBe("");
    expect(roomOf("/private-join/abc")).toBe("");
  });
});

describe("isGoloomUrl", () => {
  it("matches goloom hosts only", () => {
    expect(isGoloomUrl("wss://goloom.strm.yandex.net/join")).toBe(true);
    expect(isGoloomUrl("wss://goloom-prestable.strm.yandex.net/join")).toBe(true);
    expect(isGoloomUrl("wss://example.com/goloom")).toBe(false);
    expect(isGoloomUrl("wss://goloom.strm.yandex.net.evil.com/join")).toBe(false);
    expect(isGoloomUrl("not a url")).toBe(false);
  });
});
