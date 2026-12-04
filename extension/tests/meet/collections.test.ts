import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MeetDirectory, compressionOf, extractFacts, inflate, toBytes } from "../../src/page/adapters/meet/collections";
import { decodeSyncText } from "../../src/page/adapters/meet/sync";
import { FIXTURE_DIR, SPACE, collectionsMessage, encode, syncResponse } from "./encode";

const fixture = (name: string) => JSON.parse(readFileSync(join(FIXTURE_DIR, name), "utf8"));
const fromB64 = (s: string) => Uint8Array.from(Buffer.from(s, "base64"));
const byId = (entries: { participant: string }[]) => Object.fromEntries(entries.map((e) => [e.participant, e]));

describe("collections payloads", () => {
  it("the synthetic fixtures are what the encoder builds", async () => {
    const { raw_b64, gzip_b64, deflate_b64 } = fixture("collections.json");
    const { buildFixtures } = await import("./encode");
    expect(raw_b64).toBe((buildFixtures()["collections.json"] as { raw_b64: string }).raw_b64);
    expect((await inflate(fromB64(gzip_b64))).bytes).toEqual(fromB64(raw_b64));
    expect((await inflate(fromB64(deflate_b64))).bytes).toEqual(fromB64(raw_b64));
    expect(fixture("sync.json").text).toBe((buildFixtures()["sync.json"] as { text: string }).text);
  });

  it("gzip collections payload yields device→csrc and name", async () => {
    const { bytes, inflated } = await inflate(fromB64(fixture("collections.json").gzip_b64));
    expect(inflated).toBe(true);
    const directory = new MeetDirectory();
    directory.absorb(extractFacts(bytes));
    expect(byId(directory.snapshot())).toEqual({
      [`${SPACE}/10`]: { participant: `${SPACE}/10`, name: "Alice Example", sources: ["1111111111"] },
      // f29 display name when f2 is missing; the video output (type 2) is not a source
      [`${SPACE}/11`]: { participant: `${SPACE}/11`, name: "Гость Тестовый", sources: ["2222222222"] },
    });
  });

  it("deflate (zlib) payloads and already inflated payloads are read too", async () => {
    const { deflate_b64, raw_b64 } = fixture("collections.json");
    expect((await inflate(fromB64(deflate_b64))).inflated).toBe(true);
    const plain = await inflate(fromB64(raw_b64));
    expect(plain.inflated).toBe(false);
    expect(extractFacts(plain.bytes).sources).toHaveLength(2);
  });

  it("zlib is detected by a valid header (0x78 and a multiple of 31), not by 0x78 alone", () => {
    expect(compressionOf(Uint8Array.from([0x1f, 0x8b, 8]))).toBe("gzip");
    expect(compressionOf(Uint8Array.from([0x78, 0x9c]))).toBe("deflate");
    expect(compressionOf(Uint8Array.from([0x78, 0x01]))).toBe("deflate");
    expect(compressionOf(Uint8Array.from([0x78, 0xda]))).toBe("deflate");
    expect(compressionOf(Uint8Array.from([0x78, 0x00]))).toBeNull(); // a protobuf field 15 varint, say
    expect(compressionOf(Uint8Array.from([0x78, 0x9d]))).toBeNull();
    expect(compressionOf(Uint8Array.from([0x78]))).toBeNull();
    expect(compressionOf(Uint8Array.from([0x0a, 0x01]))).toBeNull();
  });

  it("a corrupt gzip stream is kept as it came, never thrown", async () => {
    const broken = Uint8Array.from([0x1f, 0x8b, 0x08, 0x00, 1, 2, 3]);
    const result = await inflate(broken);
    expect(result).toEqual({ bytes: broken, inflated: false });
    expect(extractFacts(result.bytes)).toEqual({ sources: [], users: [] });
  });

  it("self device marked", () => {
    const bytes = decodeSyncText(fixture("sync.json").text)!;
    const directory = new MeetDirectory();
    directory.absorb(extractFacts(bytes));
    expect(directory.snapshot()).toEqual([{ participant: `${SPACE}/12`, name: "Me Example", is_self: true }]);
  });

  it("names that are not names are ignored; the first name wins", () => {
    const users = [
      { device: `${SPACE}/1`, name: `${SPACE}/2` },
      { device: `${SPACE}/3`, name: "https://example.com/photo.jpg" },
      { device: `${SPACE}/4`, name: "x".repeat(81) },
      { device: `${SPACE}/5`, name: "First" },
      { device: `${SPACE}/5`, name: "Second" },
      { device: "not-a-device", name: "Nobody" },
    ];
    const directory = new MeetDirectory();
    directory.absorb(extractFacts(collectionsMessage([], users)));
    expect(directory.snapshot()).toEqual([{ participant: `${SPACE}/5`, name: "First" }]);
  });

  it("a stream id that is not a CSRC, or a device id of another shape, is not a source", () => {
    const facts = extractFacts(
      collectionsMessage([
        { source: "abc", device: `${SPACE}/1` },
        { source: "123", device: "spaces/x/participants/1" },
      ]),
    );
    expect(facts.sources).toEqual([]);
  });

  it("toBytes reads ArrayBuffer, typed arrays and Blobs; text is not bytes", async () => {
    const bytes = Uint8Array.from([1, 2, 3]);
    expect(await toBytes(bytes.buffer)).toEqual(bytes);
    expect(await toBytes(new DataView(bytes.buffer))).toEqual(bytes);
    expect(await toBytes(new Blob([bytes]))).toEqual(bytes);
    expect(await toBytes("text")).toBeNull();
    expect(await toBytes(42)).toBeNull();
  });
});

describe("MeetDirectory changes", () => {
  it("reports only what changed, as upserts", () => {
    const directory = new MeetDirectory();
    directory.absorb(extractFacts(collectionsMessage([{ source: "1", device: `${SPACE}/1` }])));
    expect(directory.takeChanges()).toEqual([{ participant: `${SPACE}/1`, sources: ["1"] }]);
    directory.absorb(extractFacts(collectionsMessage([{ source: "1", device: `${SPACE}/1` }])));
    expect(directory.takeChanges()).toEqual([]);
    directory.absorb(extractFacts(collectionsMessage([], [{ device: `${SPACE}/1`, name: "One" }])));
    expect(directory.takeChanges()).toEqual([{ participant: `${SPACE}/1`, name: "One", sources: ["1"] }]);
  });

  it("a CSRC that moves to another device leaves the old one (an entry with nothing left is not sent)", () => {
    const directory = new MeetDirectory();
    directory.absorb(extractFacts(collectionsMessage([{ source: "7", device: `${SPACE}/1` }])));
    directory.takeChanges();
    directory.absorb(extractFacts(collectionsMessage([{ source: "7", device: `${SPACE}/2` }])));
    // the daemon's directory is an upsert where the latest owner of a source wins
    expect(directory.takeChanges()).toEqual([{ participant: `${SPACE}/2`, sources: ["7"] }]);
    expect(directory.snapshot()).toEqual([{ participant: `${SPACE}/2`, sources: ["7"] }]);
  });

  it("sources are sorted numerically", () => {
    const directory = new MeetDirectory();
    directory.absorb(
      extractFacts(
        collectionsMessage([
          { source: "30", device: `${SPACE}/1` },
          { source: "4", device: `${SPACE}/1` },
        ]),
      ),
    );
    expect(directory.snapshot()[0]!.sources).toEqual(["4", "30"]);
  });

  it("the sync response and the channel use the same fields", () => {
    const text = syncResponse([{ device: `${SPACE}/9`, name: "Nine" }], [{ source: "99", device: `${SPACE}/9` }]);
    const directory = new MeetDirectory();
    directory.absorb(extractFacts(decodeSyncText(text)!));
    expect(directory.snapshot()).toEqual([{ participant: `${SPACE}/9`, name: "Nine", sources: ["99"] }]);
  });

  it("an empty or garbage payload gives no facts", () => {
    expect(extractFacts(new Uint8Array())).toEqual({ sources: [], users: [] });
    expect(extractFacts(Uint8Array.from([0xff, 0xff, 0xff]))).toEqual({ sources: [], users: [] });
    expect(extractFacts(encode([[1, "only a string"]]))).toEqual({ sources: [], users: [] });
  });
});
