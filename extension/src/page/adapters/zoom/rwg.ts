// Zoom conference socket ("RWG", JSON text frames {evt, seq, body}) and the WMSC "rt_channel" DataChannel: a pure whitelist parser.
// The same socket carries the media key (evt 12039, `encryptKey`): any event outside RWG_EVENTS is dropped before its body is
// kept or returned, and nothing here logs a body. Shapes come from desk research (code-level, not live-verified);
// unknown shapes give null or empty, never a throw.

export const RWG_EVENTS = { ROSTER: 7937, ACTIVE_SPEAKERS: 12033, MEDIA_NEGOTIATION: 32769, MEDIA_ACTION: 32770 } as const;

export interface RwgMessage {
  evt: number;
  body: Record<string, unknown>;
}
export interface ZoomRosterEntry {
  id: string;
  name?: string;
}

const WHITELIST: ReadonlySet<number> = new Set(Object.values(RWG_EVENTS));

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** One text frame `{evt, body}` → the message if `evt` is whitelisted; binary, non-JSON and every other event (12039 included) → null. */
function parseFrame(data: unknown): RwgMessage | null {
  if (typeof data !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  if (!isObject(parsed)) return null;
  const evt = parsed.evt;
  // The whitelist check comes before the body is touched: a non-whitelisted body is never read, kept or returned.
  if (typeof evt !== "number" || !WHITELIST.has(evt)) return null;
  const body = parsed.body;
  return isObject(body) ? { evt, body } : null;
}

/** A conference-socket frame. */
export function parseRwg(data: unknown): RwgMessage | null {
  return parseFrame(data);
}

/** A frame of the WMSC "rt_channel" DataChannel: the same envelope and the same whitelist. */
export function parseRtChannel(data: unknown): RwgMessage | null {
  return parseFrame(data);
}

/** A userId as a number; accepts a finite non-negative integer or its decimal string. */
function userIdOf(v: unknown): number | null {
  if (typeof v === "string" && /^\d{1,16}$/.test(v)) v = Number(v);
  return typeof v === "number" && Number.isFinite(v) && Number.isInteger(v) && v >= 0 ? v : null;
}

/** Zoom's `userId >> 10 << 10` as a string key, without the 32-bit overflow of `>>` (ids exceed 2^31). */
export function nodeKey(userId: unknown): string | null {
  const n = userIdOf(userId);
  return n === null ? null : String(Math.floor(n / 1024) * 1024);
}

/** Zoom's `512 & userId`: the id belongs to a screen-share audio stream. */
export function isShareAudio(userId: number): boolean {
  return Math.floor(userId / 512) % 2 === 1;
}

const NAME_DECODER = new TextDecoder("utf-8", { fatal: true });

/** base64 `dn2` → UTF-8 name; bad base64, invalid UTF-8 or an empty result → undefined. */
function decodeName(dn2: unknown): string | undefined {
  if (typeof dn2 !== "string" || dn2.length === 0) return undefined;
  try {
    const bin = atob(dn2);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    const name = NAME_DECODER.decode(bytes).trim();
    return name.length > 0 ? name : undefined;
  } catch {
    return undefined;
  }
}

function rosterEntries(list: unknown): ZoomRosterEntry[] {
  const out: ZoomRosterEntry[] = [];
  for (const e of asArray(list)) {
    if (!isObject(e)) continue;
    const id = nodeKey(e.id);
    if (id === null) continue;
    const name = decodeName(e.dn2);
    out.push(name === undefined ? { id } : { id, name });
  }
  return out;
}

/** Roster change from evt 7937: add/update upsert (an update without `dn2` carries no name), remove drops ids. Null for other events. */
export function rosterOf(m: RwgMessage): { upsert: ZoomRosterEntry[]; remove: string[] } | null {
  if (m.evt !== RWG_EVENTS.ROSTER) return null;
  const remove: string[] = [];
  for (const e of asArray(m.body.remove)) {
    const id = isObject(e) ? nodeKey(e.id) : null;
    if (id !== null) remove.push(id);
  }
  return { upsert: [...rosterEntries(m.body.add), ...rosterEntries(m.body.update)], remove };
}

/** Active speakers from evt 12033 (`asn1`..`asn3`, userIds) as nodeKeys, order kept, 0/missing/duplicates skipped. Null for other events. */
export function activeSpeakersOf(m: RwgMessage): string[] | null {
  if (m.evt !== RWG_EVENTS.ACTIVE_SPEAKERS) return null;
  const out: string[] = [];
  for (const key of ["asn1", "asn2", "asn3"]) {
    const n = userIdOf(m.body[key]);
    if (n === null || n === 0) continue;
    const k = nodeKey(n);
    if (k !== null && !out.includes(k)) out.push(k);
  }
  return out;
}

// unverified (desk research, code-level only); pin at the first live run: `associate[]` sits in body or one level below it,
// and a detach is `user_id.is_current === false`.
function associateLists(body: Record<string, unknown>): unknown[][] {
  const lists: unknown[][] = [];
  if (Array.isArray(body.associate)) lists.push(body.associate);
  for (const v of Object.values(body)) {
    if (isObject(v) && Array.isArray(v.associate)) lists.push(v.associate);
  }
  return lists;
}

/** mid → user bindings (WebRTC 2.0) from evt 32769/32770; user null = detached or unbound. Null if the frame has no `associate[]`. */
export function associationsOf(m: RwgMessage): { mid: string; user: string | null }[] | null {
  if (m.evt !== RWG_EVENTS.MEDIA_NEGOTIATION && m.evt !== RWG_EVENTS.MEDIA_ACTION) return null;
  const lists = associateLists(m.body);
  if (lists.length === 0) return null;
  const out: { mid: string; user: string | null }[] = [];
  for (const a of lists.flat()) {
    if (!isObject(a)) continue;
    const mid = typeof a.mid === "string" && a.mid.length > 0 ? a.mid : typeof a.mid === "number" && Number.isFinite(a.mid) ? String(a.mid) : null;
    if (mid === null) continue;
    const u = a.user_id;
    const user = isObject(u) && u.is_current !== false ? nodeKey(u.node_id) : null;
    out.push({ mid, user });
  }
  return out;
}

/** WebRTC 1.0 stream id `decodeURIComponent(id) = "<userId>+…"` → the user's nodeKey and the share-audio flag; anything else → null. */
export function userOfStreamId(id: string): { user: string; shareAudio: boolean } | null {
  if (typeof id !== "string") return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(id);
  } catch {
    return null;
  }
  const head = decoded.split("+")[0] ?? "";
  if (!/^\d+$/.test(head)) return null;
  const n = userIdOf(head);
  const user = nodeKey(n);
  return n === null || user === null ? null : { user, shareAudio: isShareAudio(n) };
}
