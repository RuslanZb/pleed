/**
 * Schema-less protobuf reader for Meet's payloads (port of the v1 `pb_parse` / `walk`). Meet's
 * schema is not public and changes; the adapter only needs a few known field numbers, found by
 * walking every nested message.
 */

/** One field value. `wire` 0: varint in `num` (exact up to 2^53); 1, 2, 5: bytes in `bytes`. */
export interface PbField {
  wire: 0 | 1 | 2 | 5;
  num?: number;
  bytes?: Uint8Array;
}
export type PbMessage = Map<number, PbField[]>;

const MAX_DEPTH = 12;
const decoder = new TextDecoder("utf-8", { fatal: true });
// Python's str.isprintable: no control/format/unassigned characters and no separator but the ASCII space.
const PRINTABLE = /^(?:[^\p{C}\p{Z}]| )*$/u;

/** Varint at `i`: [value, next index], or null when cut short or longer than 10 bytes. */
function varint(buf: Uint8Array, start: number): [number, number] | null {
  let value = 0;
  let scale = 1;
  for (let i = start; i < buf.length && i < start + 10; i++) {
    const byte = buf[i]!;
    value += (byte & 0x7f) * scale; // multiplication, not shifts: no 32-bit overflow
    scale *= 128;
    if (!(byte & 0x80)) return [value, i + 1];
  }
  return null;
}

/** One message as field number → values, or null when `buf` is not a valid message. */
export function parseMessage(buf: Uint8Array): PbMessage | null {
  const out: PbMessage = new Map();
  let i = 0;
  while (i < buf.length) {
    const key = varint(buf, i);
    if (!key) return null;
    i = key[1];
    const field = Math.floor(key[0] / 8);
    const wire = key[0] % 8;
    if (field === 0) return null;
    let value: PbField;
    if (wire === 0) {
      const v = varint(buf, i);
      if (!v) return null;
      value = { wire, num: v[0] };
      i = v[1];
    } else if (wire === 2) {
      const len = varint(buf, i);
      if (!len || len[1] + len[0] > buf.length) return null;
      value = { wire, bytes: buf.subarray(len[1], len[1] + len[0]) };
      i = len[1] + len[0];
    } else if (wire === 1 || wire === 5) {
      const size = wire === 1 ? 8 : 4;
      if (i + size > buf.length) return null;
      value = { wire, bytes: buf.subarray(i, i + size) };
      i += size;
    } else {
      return null; // groups (3, 4) and invalid wire types
    }
    const values = out.get(field);
    if (values) values.push(value);
    else out.set(field, [value]);
  }
  return out;
}

/** The bytes as a printable UTF-8 string, or null (binary, a nested message...). */
export function asString(bytes: Uint8Array): string | null {
  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch {
    return null;
  }
  return PRINTABLE.test(text) ? text : null;
}

/** Every non-empty printable string of a field. */
export function strings(message: PbMessage, field: number): string[] {
  const out: string[] = [];
  for (const value of message.get(field) ?? []) {
    if (value.wire !== 2) continue;
    const text = asString(value.bytes!);
    if (text) out.push(text);
  }
  return out;
}

export const firstString = (message: PbMessage, field: number): string | undefined => strings(message, field)[0];

/** Every message nested in `buf`, itself first (depth-first, at most 12 levels down). */
export function* walk(buf: Uint8Array, depth = 0): Generator<PbMessage> {
  if (depth > MAX_DEPTH) return;
  const message = parseMessage(buf);
  if (!message || message.size === 0) return;
  yield message;
  for (const values of message.values()) {
    for (const value of values) {
      if (value.wire === 2 && value.bytes!.length > 1 && asString(value.bytes!) === null) {
        yield* walk(value.bytes!, depth + 1);
      }
    }
  }
}
