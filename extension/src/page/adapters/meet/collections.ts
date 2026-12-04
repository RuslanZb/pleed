/**
 * Meet's participant data: the `collections` data channel messages and the
 * SyncMeetingSpaceCollections responses share one protobuf vocabulary (port of the v1
 * `Directory.absorb` / `unpack`):
 *
 * - DeviceOutput (at .1.2.3.2 of a channel message): f2 type (1 = audio), f4 streamId (the CSRC,
 *   as a decimal string), f6 deviceId `spaces/<id>/devices/<n>`;
 * - UserInfo (at .1.2.13.1.2, and .2.2.2 in a sync response): f1 deviceId, f2 name (f29 the
 *   display name as a fallback), f7 present = the current user.
 *
 * Fields are found by walking every nested message, so a moved branch keeps working. The
 * directory turns these facts, plus DOM tile names, into protocol `directory` entries.
 */

import { strings, walk } from "./protobuf";

export const DEVICE_RE = /^spaces\/[^/]+\/devices\/[^/]+$/;
const CSRC_RE = /^[0-9]+$/;
const MAX_NAME = 80;
const AUDIO = 1;

export interface SourceFact {
  /** CSRC, decimal string. */
  source: string;
  device: string;
}
export interface UserFact {
  device: string;
  name?: string;
  self: boolean;
}
export interface Facts {
  sources: SourceFact[];
  users: UserFact[];
}

export interface DirectoryEntry {
  participant: string;
  name?: string;
  is_self?: boolean;
  sources?: string[];
}

const plausibleName = (name: string) => !DEVICE_RE.test(name) && !name.startsWith("http") && name.length <= MAX_NAME;

/** Device outputs and user infos found anywhere in one decoded payload. */
export function extractFacts(bytes: Uint8Array): Facts {
  const facts: Facts = { sources: [], users: [] };
  for (const message of walk(bytes)) {
    const device = strings(message, 6)[0];
    const source = strings(message, 4)[0];
    if (device && DEVICE_RE.test(device) && source && CSRC_RE.test(source)) {
      const type = message.get(2)?.[0];
      // An output without a type, or with a non-varint one, is taken as audio (as in v1).
      if (!type || type.wire !== 0 || type.num === AUDIO) facts.sources.push({ source, device });
    }
    const user = strings(message, 1)[0];
    if (user && DEVICE_RE.test(user)) {
      const name = strings(message, 2)[0] ?? strings(message, 29)[0];
      const self = strings(message, 7).length > 0;
      facts.users.push({ device: user, ...(name && plausibleName(name) ? { name } : {}), self });
    }
  }
  return facts;
}

/** Message data of a data channel: ArrayBuffer, a typed array / DataView, or a Blob. Text is null. */
export async function toBytes(data: unknown): Promise<Uint8Array | null> {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (typeof Blob !== "undefined" && data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
  return null;
}

/** Base64 of bytes, in slices (String.fromCharCode takes a bounded number of arguments). */
export function b64encode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

type Compression = "gzip" | "deflate";

export function compressionOf(bytes: Uint8Array): Compression | null {
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) return "gzip";
  // zlib header: CM 8 / CINFO 7 (0x78), and the two header bytes are a multiple of 31 (FCHECK)
  if (bytes.length >= 2 && bytes[0] === 0x78 && ((bytes[0] << 8) | bytes[1]!) % 31 === 0) return "deflate";
  return null;
}

/** Channel payloads come gzip- or zlib-compressed; anything that does not inflate is kept as it came. */
export async function inflate(bytes: Uint8Array): Promise<{ bytes: Uint8Array; inflated: boolean }> {
  const format = compressionOf(bytes);
  if (!format || typeof DecompressionStream === "undefined") return { bytes, inflated: false };
  try {
    const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream(format));
    return { bytes: new Uint8Array(await new Response(stream).arrayBuffer()), inflated: true };
  } catch {
    return { bytes, inflated: false };
  }
}

interface Device {
  name?: string;
  /** Where the name came from: Meet's own messages win over the DOM tiles. */
  nameFrom?: "meet" | "dom";
  self: boolean;
  sources: Set<string>;
}

/** What the page knows about the participants; reports upserts of what changed. */
export class MeetDirectory {
  private readonly devices = new Map<string, Device>();
  private readonly owner = new Map<string, string>(); // CSRC → device
  private readonly dirty = new Set<string>();

  absorb(facts: Facts): void {
    for (const { source, device } of facts.sources) {
      const previous = this.owner.get(source);
      if (previous === device) continue;
      if (previous) this.device(previous).sources.delete(source); // the latest owner wins
      this.owner.set(source, device);
      this.device(device).sources.add(source);
      this.dirty.add(device);
    }
    for (const user of facts.users) {
      const entry = this.device(user.device);
      // The first name Meet gives is kept (v1); it replaces a name read from a tile.
      if (user.name && entry.nameFrom !== "meet") this.setName(user.device, entry, user.name, "meet");
      if (user.self) this.markSelf(user.device, entry);
    }
  }

  /** Forget everything (another meeting). */
  clear(): void {
    this.devices.clear();
    this.owner.clear();
    this.dirty.clear();
  }

  absorbDom(tiles: readonly { device: string; name?: string; self: boolean }[]): void {
    for (const tile of tiles) {
      const entry = this.device(tile.device);
      if (tile.name && entry.nameFrom !== "meet") this.setName(tile.device, entry, tile.name, "dom");
      if (tile.self) this.markSelf(tile.device, entry);
    }
  }

  /** Entries changed since the last call. */
  takeChanges(): DirectoryEntry[] {
    const out = [...this.dirty].flatMap((id) => this.entry(id) ?? []);
    this.dirty.clear();
    return out;
  }

  /** Everything known (for a session that starts after the facts came). */
  snapshot(): DirectoryEntry[] {
    return [...this.devices.keys()].flatMap((id) => this.entry(id) ?? []);
  }

  private device(id: string): Device {
    let entry = this.devices.get(id);
    if (!entry) this.devices.set(id, (entry = { self: false, sources: new Set() }));
    return entry;
  }

  private setName(id: string, entry: Device, name: string, from: "meet" | "dom"): void {
    entry.nameFrom = from;
    if (entry.name === name) return;
    entry.name = name;
    this.dirty.add(id);
  }

  private markSelf(id: string, entry: Device): void {
    if (entry.self) return;
    entry.self = true; // never forgotten
    this.dirty.add(id);
  }

  /** The protocol entry, or null when nothing is known about the device. */
  private entry(id: string): DirectoryEntry | null {
    const device = this.devices.get(id)!;
    if (!device.name && !device.self && device.sources.size === 0) return null;
    const sources = [...device.sources].sort((a, b) => Number(a) - Number(b) || a.localeCompare(b));
    return {
      participant: id,
      ...(device.name ? { name: device.name } : {}),
      ...(device.self ? { is_self: true } : {}),
      ...(sources.length ? { sources } : {}),
    };
  }
}
