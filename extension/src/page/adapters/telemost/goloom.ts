// Yandex Telemost signalling ("goloom", JSON over WebSocket): a pure whitelist parser.
// It returns only the fields named below; `hello` credentials and `sessionSecret` never leave `selfOf`'s input.
// Shapes come from the live probe (roster: updateDescription/upsertDescription/removeDescription,
// slotsConfig.slots[] = {participant|participantVideoByMid|selfView|..., vad}); unknown shapes give null or empty, never a throw.
import type { MixedSpec } from "../../../shared/protocol";

export const TELEMOST_HOSTS = ["telemost.yandex.ru", "telemost.360.yandex.ru"] as const;
// The mix carries every remote voice; the server VAD turns on ~350 ms late and off ~1.5 s late (Kuali, live probe).
// off_lag is 1200, not 1500: the 300 ms margin keeps the last word when the hangover is shorter; Silero VAD trims the silent rest.
export const TELEMOST_MIX: MixedSpec = { signal: "multi", on_lag_ms: 350, off_lag_ms: 1200 };

export interface GoloomMessage {
  kind: string;
  body: Record<string, unknown>;
}
export interface RosterEntry {
  id: string;
  name?: string;
}

const GOLOOM_HOST = /^goloom[a-z0-9-]*\.strm\.yandex\.net$/;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const nonEmptyString = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** True for a goloom signalling socket URL (host goloom*.strm.yandex.net, prestable included). */
export function isGoloomUrl(url: string): boolean {
  try {
    return GOLOOM_HOST.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** One text frame `{uid, <kind>: body}` → its kind and body; anything else (binary, arrays, non-JSON) → null. */
export function parseGoloom(data: unknown): GoloomMessage | null {
  if (typeof data !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  if (!isObject(parsed)) return null;
  for (const [kind, body] of Object.entries(parsed)) {
    if (kind !== "uid" && isObject(body)) return { kind, body };
  }
  return null;
}

/** Roster change: a snapshot or upsert adds/renames entries, a remove drops ids. Null for other kinds. */
export function rosterOf(m: GoloomMessage): { upsert: RosterEntry[]; remove: string[] } | null {
  if (m.kind === "updateDescription" || m.kind === "upsertDescription") {
    const upsert: RosterEntry[] = [];
    for (const d of asArray(m.body.description)) {
      if (!isObject(d) || !nonEmptyString(d.id)) continue;
      const name = isObject(d.meta) ? d.meta.name : undefined;
      upsert.push(nonEmptyString(name) ? { id: d.id, name } : { id: d.id });
    }
    return { upsert, remove: [] };
  }
  if (m.kind === "removeDescription") {
    return { upsert: [], remove: asArray(m.body.descriptionId).filter(nonEmptyString) };
  }
  return null;
}

const isSlotsConfig = (m: GoloomMessage): boolean => m.kind === "slotsConfig";

/** The participant a slot shows; screen-share, self-view and empty slots show none. */
function slotParticipant(slot: unknown): string | null {
  if (!isObject(slot) || "selfView" in slot || "participantScreenSharingByMid" in slot) return null;
  for (const key of ["participant", "participantVideoByMid"]) {
    const v = slot[key];
    if (isObject(v) && nonEmptyString(v.participantId)) return v.participantId;
  }
  return null;
}

/** slotsConfig: sorted unique ids of participants whose slot has `vad === true`; null for other kinds. */
export function speakingOf(m: GoloomMessage): string[] | null {
  if (!isSlotsConfig(m)) return null;
  const ids = new Set<string>();
  for (const slot of asArray(m.body.slots)) {
    const id = slotParticipant(slot);
    if (id !== null && (slot as Record<string, unknown>).vad === true) ids.add(id);
  }
  return [...ids].sort();
}

/** slotsConfig: how many slots the server laid out (every kind of slot, empty ones included); null for other kinds. */
export function slotCountOf(m: GoloomMessage): number | null {
  return isSlotsConfig(m) ? asArray(m.body.slots).length : null;
}

/** The client's own `hello`: participant id and display name, nothing else (credentials stay out). */
export function selfOf(m: GoloomMessage): RosterEntry | null {
  if (m.kind !== "hello" || !nonEmptyString(m.body.participantId)) return null;
  const meta = m.body.participantMeta;
  const name = isObject(meta) ? meta.name : undefined;
  return nonEmptyString(name) ? { id: m.body.participantId, name } : { id: m.body.participantId };
}

/** The client's `leaveRoom`. */
export function isLeave(m: GoloomMessage): boolean {
  return m.kind === "leaveRoom";
}

/** `/private-join/<digits>` → digits, anything else → "". */
export function roomOf(pathname: string): string {
  return /^\/private-join\/(\d+)(?:\/|$)/.exec(pathname)?.[1] ?? "";
}
