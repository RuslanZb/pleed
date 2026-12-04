import { describe, expect, it } from "vitest";
import {
  RWG_EVENTS,
  activeSpeakersOf,
  associationsOf,
  isShareAudio,
  nodeKey,
  parseRtChannel,
  parseRwg,
  rosterOf,
  userOfStreamId,
  type RwgMessage,
} from "../../src/page/adapters/zoom/rwg";
import fixture from "../fixtures/zoom/rwg.json";

const frames = fixture as unknown as Record<string, unknown>;
const text = (name: string): string => (typeof frames[name] === "string" ? (frames[name] as string) : JSON.stringify(frames[name]));
const msg = (name: string): RwgMessage => {
  const m = parseRwg(text(name));
  if (!m) throw new Error(`fixture ${name} did not parse`);
  return m;
};

describe("constants", () => {
  it("whitelisted events", () => {
    expect(RWG_EVENTS).toEqual({ ROSTER: 7937, ACTIVE_SPEAKERS: 12033, MEDIA_NEGOTIATION: 32769, MEDIA_ACTION: 32770 });
  });
});

describe("parseRwg", () => {
  it("only whitelisted events pass", () => {
    expect(parseRwg(text("rosterAdd"))?.evt).toBe(7937);
    expect(parseRwg(text("speakersOne"))?.evt).toBe(12033);
    expect(parseRwg(text("associate"))?.evt).toBe(32769);
    expect(parseRwg(text("associateNested"))?.evt).toBe(32770);
    for (const name of ["mediaKey", "sidecar", "unknown", "noEvt", "stringEvt", "badJson"]) {
      expect(parseRwg(text(name)), name).toBeNull();
    }
    expect(parseRwg(new Uint8Array(frames.binaryPing as number[]).buffer)).toBeNull();
    expect(parseRwg(new Uint8Array(frames.binaryPing as number[]))).toBeNull();
    expect(parseRwg("{bad")).toBeNull();
    expect(parseRwg("[1,2]")).toBeNull();
    expect(parseRwg(null)).toBeNull();
    expect(parseRwg(undefined)).toBeNull();
    expect(parseRwg({ evt: 7937, body: {} })).toBeNull();
  });

  it("a whitelisted event with a non-object body gives null", () => {
    expect(parseRwg('{"evt":7937,"body":[1]}')).toBeNull();
    expect(parseRwg('{"evt":7937}')).toBeNull();
  });

  it("the media key never leaves the parser", () => {
    for (const parse of [parseRwg, parseRtChannel]) {
      for (const name of Object.keys(frames)) {
        const m = parse(text(name));
        const dump = JSON.stringify(m);
        expect(dump, name).not.toContain("KEY-NOT-REAL");
        expect(dump, name).not.toContain("encryptKey");
        if (m) {
          for (const out of [rosterOf(m), activeSpeakersOf(m), associationsOf(m)]) {
            expect(JSON.stringify(out), name).not.toContain("KEY-NOT-REAL");
          }
        }
      }
    }
  });
});

describe("parseRtChannel", () => {
  it("rt_channel frames use the same whitelist", () => {
    expect(parseRtChannel(text("rtChannelSpeakers"))?.evt).toBe(12033);
    expect(parseRtChannel(text("associate"))?.evt).toBe(32769);
    expect(parseRtChannel(text("rtChannelKey"))).toBeNull();
    expect(parseRtChannel(text("unknown"))).toBeNull();
    expect(parseRtChannel(text("badJson"))).toBeNull();
    expect(parseRtChannel(new ArrayBuffer(4))).toBeNull();
    expect(parseRtChannel(undefined)).toBeNull();
  });
});

describe("nodeKey", () => {
  it("drops the low 10 bits and handles ids above 2^31", () => {
    expect(nodeKey(16778241)).toBe("16778240");
    expect(nodeKey(16778240)).toBe("16778240");
    expect(nodeKey(1023)).toBe("0");
    expect(nodeKey(1025)).toBe("1024");
    expect(nodeKey(4294968321)).toBe("4294968320"); // 2^32 + 1025; `>>` would wrap to 1024
    expect(nodeKey(2 ** 31 + 5)).toBe(String(2 ** 31));
    expect(nodeKey("16778241")).toBe("16778240");
  });

  it("rejects anything but a finite non-negative integer", () => {
    for (const bad of [-1, 1.5, NaN, Infinity, "abc", "", "-5", null, undefined, {}, [], true]) {
      expect(nodeKey(bad), String(bad)).toBeNull();
    }
  });
});

describe("isShareAudio", () => {
  it("share-audio flag is bit 512 of the user id", () => {
    expect(isShareAudio(16778240)).toBe(false);
    expect(isShareAudio(16778240 + 512)).toBe(true);
    expect(isShareAudio(16778240 + 512 + 7)).toBe(true);
    expect(isShareAudio(16778240 + 1024)).toBe(false);
    expect(isShareAudio(2 ** 32 + 512)).toBe(true);
    expect(isShareAudio(2 ** 32)).toBe(false);
  });
});

describe("rosterOf", () => {
  it("roster add", () => {
    expect(rosterOf(msg("rosterAdd"))).toEqual({
      upsert: [
        { id: "16778240", name: "Anna Test" },
        { id: "16779264", name: "Борис" },
        { id: "16780288", name: "Ведущий" },
      ],
      remove: [],
    });
  });

  it("update with a new name", () => {
    expect(rosterOf(msg("rosterUpdateName"))).toEqual({ upsert: [{ id: "16779264", name: "Анна Тестова" }], remove: [] });
  });

  it("update without dn2 keeps no name", () => {
    const r = rosterOf(msg("rosterUpdateNoName"));
    expect(r).toEqual({ upsert: [{ id: "16778240" }], remove: [] });
    expect(r?.upsert[0]).not.toHaveProperty("name");
  });

  it("remove", () => {
    expect(rosterOf(msg("rosterRemove"))).toEqual({ upsert: [], remove: ["16778240", "16779264"] });
  });

  it("cyrillic dn2 decodes", () => {
    expect(rosterOf(msg("rosterUpdateName"))?.upsert[0]?.name).toBe("Анна Тестова");
  });

  it("bad base64 and invalid UTF-8 give no name, not a throw", () => {
    expect(rosterOf(msg("rosterBadName"))).toEqual({ upsert: [{ id: "16781312" }, { id: "16782336" }], remove: [] });
  });

  it("ids above 2^31 keep their key", () => {
    expect(rosterOf(msg("rosterBig"))?.upsert).toEqual([{ id: "4294968320", name: "Anna Test" }]);
  });

  it("other events and malformed entries", () => {
    expect(rosterOf(msg("speakersOne"))).toBeNull();
    expect(rosterOf({ evt: 7937, body: { add: "x", update: [null, 5, {}, { id: -1 }], remove: [{}, null, { id: "z" }] } })).toEqual({
      upsert: [],
      remove: [],
    });
  });
});

describe("activeSpeakersOf", () => {
  it("one speaker, zeros skipped", () => {
    expect(activeSpeakersOf(msg("speakersOne"))).toEqual(["16778240"]);
  });

  it("three speakers in order", () => {
    expect(activeSpeakersOf(msg("speakersThree"))).toEqual(["16779264", "16778240", "16780288"]);
  });

  it("order is asn1, asn2, asn3 whatever the key order; zeros and missing skipped", () => {
    expect(activeSpeakersOf(msg("speakersGaps"))).toEqual(["16779264", "16780288"]);
    expect(activeSpeakersOf({ evt: 12033, body: {} })).toEqual([]);
    expect(activeSpeakersOf({ evt: 12033, body: { asn1: "x", asn2: -3, asn3: 16778241 } })).toEqual(["16778240"]);
  });

  it("other events give null", () => {
    expect(activeSpeakersOf(msg("rosterAdd"))).toBeNull();
  });
});

describe("associationsOf", () => {
  it("associations bind mids", () => {
    expect(associationsOf(msg("associate"))).toEqual([
      { mid: "3", user: "16778240" },
      { mid: "4", user: "16779264" },
      { mid: "5", user: "16780288" },
    ]);
  });

  it("finds associate[] nested one level under body", () => {
    expect(associationsOf(msg("associateNested"))).toEqual([{ mid: "3", user: "16779264" }]);
  });

  it("is_current false detaches; a missing user_id is unbound", () => {
    expect(associationsOf(msg("associateDetach"))).toEqual([
      { mid: "3", user: null },
      { mid: "4", user: null },
    ]);
  });

  it("no associate[] gives null; wrong event gives null; junk entries are skipped", () => {
    expect(associationsOf(msg("negotiationNoAssociate"))).toBeNull();
    expect(associationsOf(msg("rosterAdd"))).toBeNull();
    expect(associationsOf({ evt: 32770, body: { associate: [null, 7, {}, { mid: "" }, { mid: "9", user_id: { node_id: "x" } }] } })).toEqual([
      { mid: "9", user: null },
    ]);
  });
});

describe("userOfStreamId", () => {
  it('stream id "16778240%2B…" gives the user', () => {
    expect(userOfStreamId("16778240%2Bcname-fake")).toEqual({ user: "16778240", shareAudio: false });
    expect(userOfStreamId("16778241+abc")).toEqual({ user: "16778240", shareAudio: false });
  });

  it("share audio is flagged", () => {
    expect(userOfStreamId(`${16778240 + 512}%2Bx`)).toEqual({ user: "16778240", shareAudio: true });
  });

  it("a non-numeric id gives null", () => {
    for (const bad of ["abc+def", "", "+x", "%2B", "%E0%A4%A", "-5+x", "1.5+x"]) {
      expect(userOfStreamId(bad), bad).toBeNull();
    }
  });
});
