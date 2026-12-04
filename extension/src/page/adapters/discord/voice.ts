// Discord voice gateway (`*.discord.media`, JSON text frames over WebSocket): a pure whitelist parser.
// The main gateway is compressed (zlib/zstd stream) and may be ETF-encoded; the voice gateway's client op 0 Identify
// carries server_id, channel_id and user_id as plain JSON (bundle build 685495).
// Identify and Resume (`{server_id, session_id, token, seq_ack}`) also carry `token` and `session_id`: they never leave `identityOf`'s input.
// Unknown shapes give null, never a throw.

export const DISCORD_HOSTS = ["discord.com", "ptb.discord.com", "canary.discord.com"] as const;

/** `d` is the raw payload: for op 0/7 it holds `token` and `session_id`. Consumers must never log, store or forward it. */
export interface VoiceFrame {
  op: number;
  d: Record<string, unknown>;
}
export interface CallIdentity {
  serverId: string;
  channelId: string;
  userId?: string;
}

const VOICE_HOST_SUFFIX = ".discord.media";
// Snowflakes are decimal strings; the client pads missing ids with "default", "" or "{uuid}".
const SNOWFLAKE = /^\d{5,20}$/;
const STREAM_ID = /^(?<userId>\d{5,20})-(?<ssrc>\d+)$/;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const snowflake = (v: unknown): string | null => (typeof v === "string" && SNOWFLAKE.test(v) ? v : null);
const wholeNumber = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);

/** True for a voice gateway socket URL (hostname ends with `.discord.media`). */
export function isVoiceUrl(url: string): boolean {
  try {
    return new URL(url).hostname.toLowerCase().endsWith(VOICE_HOST_SUFFIX);
  } catch {
    return false;
  }
}

/** One text frame `{op, d}` → its opcode and payload (`d` may be absent: {}); binary, non-JSON and non-envelopes → null. */
export function parseVoiceFrame(data: unknown): VoiceFrame | null {
  if (typeof data !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return null;
  }
  if (!isObject(parsed)) return null;
  const op = wholeNumber(parsed.op);
  if (op === null) return null;
  return { op, d: isObject(parsed.d) ? parsed.d : {} };
}

/**
 * Where the client is and who it is: client op 0 Identify (server, channel, user). Op 7 Resume has no channel or user: see `resumeOf`.
 * Padding ids give null; an unusable user_id is dropped, the call stays identified. Token and session_id are never returned.
 */
export function identityOf(f: VoiceFrame): CallIdentity | null {
  if (f.op !== 0) return null;
  const serverId = snowflake(f.d.server_id);
  const channelId = snowflake(f.d.channel_id);
  if (serverId === null || channelId === null) return null;
  const userId = snowflake(f.d.user_id);
  return userId === null ? { serverId, channelId } : { serverId, channelId, userId };
}

/**
 * Client op 7 Resume (a reconnect of the same voice session) → its server_id, so the adapter can check it against the
 * `CallIdentity` it kept from the first op 0. Token, session_id and seq_ack are never returned.
 */
export function resumeOf(f: VoiceFrame): string | null {
  return f.op === 7 ? snowflake(f.d.server_id) : null;
}

/** Op 5 Speaking: who, on which ssrc, with which flags. The client's own frame has no user_id → null. */
export function speakingOf(f: VoiceFrame): { userId: string; ssrc: number; speaking: number } | null {
  if (f.op !== 5) return null;
  const userId = snowflake(f.d.user_id);
  const ssrc = wholeNumber(f.d.ssrc);
  const speaking = wholeNumber(f.d.speaking);
  if (userId === null || ssrc === null || speaking === null) return null;
  return { userId, ssrc, speaking };
}

/** Op 11 clients connect: the usable user ids (padding dropped); null for other ops or a missing list. */
export function connectedOf(f: VoiceFrame): string[] | null {
  if (f.op !== 11 || !Array.isArray(f.d.user_ids)) return null;
  return f.d.user_ids.map(snowflake).filter((id): id is string => id !== null);
}

/** Op 13 client disconnect: the user id. */
export function disconnectedOf(f: VoiceFrame): string | null {
  return f.op === 13 ? snowflake(f.d.user_id) : null;
}

/** A media stream id `<userId>-<ssrc>` → its parts. */
export function userOfStreamId(id: string): { userId: string; ssrc: number } | null {
  const g = STREAM_ID.exec(id)?.groups;
  if (!g?.userId || !g.ssrc) return null;
  const ssrc = Number(g.ssrc);
  return Number.isSafeInteger(ssrc) ? { userId: g.userId, ssrc } : null;
}

/** The meeting code of a call: `@me/<channel>` for DM and group calls (server id equals channel id), else `<server>/<channel>`. */
export function meetingCode(c: CallIdentity): string {
  return c.serverId === c.channelId ? `@me/${c.channelId}` : `${c.serverId}/${c.channelId}`;
}
