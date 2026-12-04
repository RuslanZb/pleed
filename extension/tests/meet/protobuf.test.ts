import { describe, expect, it } from "vitest";
import { asString, firstString, parseMessage, walk } from "../../src/page/adapters/meet/protobuf";
import { encode } from "./encode";

describe("meet protobuf", () => {
  it("protobuf parses nested varint/len fields", () => {
    const bytes = encode([
      [1, 150],
      [2, "hello"],
      [3, [[1, 300], [4, "inner"]]],
      [2, "again"],
    ]);
    const message = parseMessage(bytes)!;
    expect(message).not.toBeNull();
    expect(message.get(1)).toEqual([{ wire: 0, num: 150 }]);
    expect(message.get(2)!.map((f) => asString(f.bytes!))).toEqual(["hello", "again"]);
    const nested = parseMessage(message.get(3)![0]!.bytes!)!;
    expect(nested.get(1)).toEqual([{ wire: 0, num: 300 }]);
    expect(firstString(nested, 4)).toBe("inner");
  });

  it("reads large varints (CSRCs, timestamps) without 32-bit overflow", () => {
    const message = parseMessage(encode([[1, 2_744_197_215], [2, 1_796_292_930_000]]))!;
    expect(message.get(1)![0]!.num).toBe(2_744_197_215);
    expect(message.get(2)![0]!.num).toBe(1_796_292_930_000);
  });

  it("reads fixed32 and fixed64 fields", () => {
    const bytes = Uint8Array.from([0x0d, 1, 2, 3, 4, 0x11, 1, 2, 3, 4, 5, 6, 7, 8]);
    const message = parseMessage(bytes)!;
    expect(message.get(1)![0]!.wire).toBe(5);
    expect(message.get(2)![0]!.wire).toBe(1);
  });

  it("refuses what is not a message", () => {
    expect(parseMessage(Uint8Array.from([0x0a, 0x05, 0x61]))).toBeNull(); // length past the end
    expect(parseMessage(Uint8Array.from([0x00, 0x01]))).toBeNull(); // field 0
    expect(parseMessage(Uint8Array.from([0x0b]))).toBeNull(); // wire type 3 (groups)
    expect(parseMessage(Uint8Array.from([0x08, 0x80]))).toBeNull(); // varint cut short
    expect(parseMessage(Uint8Array.from([0x08, ...Array(11).fill(0xff), 0x01]))).toBeNull(); // varint too long
  });

  it("decodes printable UTF-8 strings only (like Python's str.isprintable)", () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    expect(asString(enc("Гость Тестовый"))).toBe("Гость Тестовый");
    expect(asString(enc("spaces/a/devices/1"))).toBe("spaces/a/devices/1");
    expect(asString(enc("tab\there"))).toBeNull();
    expect(asString(enc("no break"))).toBeNull(); // a separator other than the ASCII space
    expect(asString(Uint8Array.from([0xff, 0xfe]))).toBeNull(); // not UTF-8
    expect(asString(Uint8Array.from([]))).toBe("");
  });

  it("walk yields every nested message, not strings", () => {
    const bytes = encode([[1, [[2, [[3, [[4, "deep"]]]]]]], [5, "top"]]);
    const messages = [...walk(bytes)];
    expect(messages).toHaveLength(4);
    expect(firstString(messages[3]!, 4)).toBe("deep");
  });

  it("walk stops at depth 12", () => {
    let fields: Parameters<typeof encode>[0] = [[1, "leaf"]];
    for (let i = 0; i < 20; i++) fields = [[1, fields]];
    expect([...walk(encode(fields))]).toHaveLength(13);
  });
});
