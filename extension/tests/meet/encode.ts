/**
 * Protobuf encoder for synthetic Meet payloads (generic names, no real people). The shapes copy
 * where Meet puts its fields: DeviceOutput at .1.2.3.2 of a `collections` message (f2 type,
 * f4 streamId = CSRC, f6 deviceId), UserInfo at .1.2.13.1.2 (f1 deviceId, f2 name, f29 display
 * name, f7 current-user marker) and at .2.2.2 of a SyncMeetingSpaceCollections response.
 *
 * `node tests/meet/encode.ts --write` regenerates `tests/fixtures/meet/*.json`.
 */
import { deflateSync, gzipSync } from "node:zlib";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** A field: a number is a varint, a string UTF-8 bytes, an array a nested message. */
export type Field = [number, number | string | Uint8Array | Field[]];

function varint(n: number): number[] {
  const out: number[] = [];
  let v = n;
  while (v >= 0x80) {
    out.push((v % 0x80) | 0x80);
    v = Math.floor(v / 0x80);
  }
  out.push(v);
  return out;
}

export function encode(fields: Field[]): Uint8Array {
  const out: number[] = [];
  for (const [num, value] of fields) {
    if (typeof value === "number") {
      out.push(...varint(num * 8), ...varint(value));
      continue;
    }
    const bytes =
      typeof value === "string" ? new TextEncoder().encode(value) : value instanceof Uint8Array ? value : encode(value);
    out.push(...varint(num * 8 + 2), ...varint(bytes.length), ...bytes);
  }
  return Uint8Array.from(out);
}

export interface DeviceOutputSpec {
  source: string;
  device: string;
  /** 1 = audio (the default), 2 = video... */
  type?: number;
}
export interface UserSpec {
  device: string;
  name?: string;
  displayName?: string;
  self?: boolean;
}

export const deviceOutput = (d: DeviceOutputSpec): Field[] => [
  [1, `output-${d.source}`],
  [2, d.type ?? 1],
  [4, d.source],
  [6, d.device],
];

export const userInfo = (u: UserSpec): Field[] => [
  [1, u.device],
  ...(u.name === undefined ? [] : ([[2, u.name]] as Field[])),
  [5, 1],
  ...(u.self ? ([[7, "1"]] as Field[]) : []),
  ...(u.displayName === undefined ? [] : ([[29, u.displayName]] as Field[])),
];

/** A `collections` data channel message (before compression). */
export function collectionsMessage(outputs: DeviceOutputSpec[], users: UserSpec[] = []): Uint8Array {
  const inner: Field[] = [
    [1, "spaces/space-1"],
    ...outputs.map((d): Field => [3, [[2, deviceOutput(d)]]]),
    ...users.map((u): Field => [13, [[1, [[2, userInfo(u)]]]]]),
  ];
  return encode([[1, [[2, inner]]]]);
}

/** A SyncMeetingSpaceCollections response body: base64 of the protobuf. */
export function syncResponse(users: UserSpec[], outputs: DeviceOutputSpec[] = []): string {
  const bytes = encode([
    [1, [[2, [[1, "spaces/space-1"], ...outputs.map((d): Field => [3, [[2, deviceOutput(d)]]])]]]],
    ...users.map((u): Field => [2, [[2, [[2, userInfo(u)]]]]]),
  ]);
  return Buffer.from(bytes).toString("base64");
}

export const SPACE = "spaces/space-1/devices";
export const FIXTURE_OUTPUTS: DeviceOutputSpec[] = [
  { source: "1111111111", device: `${SPACE}/10` },
  { source: "2222222222", device: `${SPACE}/11` },
  { source: "3333333333", device: `${SPACE}/11`, type: 2 }, // video: not an audio source
];
export const FIXTURE_USERS: UserSpec[] = [
  { device: `${SPACE}/10`, name: "Alice Example" },
  { device: `${SPACE}/11`, displayName: "Гость Тестовый" },
];
export const FIXTURE_SYNC_USERS: UserSpec[] = [{ device: `${SPACE}/12`, name: "Me Example", self: true }];

export const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

export function buildFixtures(): Record<string, unknown> {
  const raw = collectionsMessage(FIXTURE_OUTPUTS, FIXTURE_USERS);
  return {
    "collections.json": {
      about: "Synthetic collections message, built by tests/meet/encode.ts",
      raw_b64: b64(raw),
      gzip_b64: b64(gzipSync(raw)),
      deflate_b64: b64(deflateSync(raw)),
    },
    "sync.json": {
      about: "Synthetic SyncMeetingSpaceCollections response, built by tests/meet/encode.ts",
      text: syncResponse(FIXTURE_SYNC_USERS),
    },
  };
}

export const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "meet");

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes("--write")) {
  for (const [name, content] of Object.entries(buildFixtures())) {
    writeFileSync(join(FIXTURE_DIR, name), JSON.stringify(content, null, 2) + "\n");
  }
}
