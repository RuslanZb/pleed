/**
 * Discord web adapter (discord.com, ptb, canary; top frame). Discord's web client decrypts each remote
 * user's voice into its own audio track (stream id `<userId>-<ssrc>`), so every user is recorded as a
 * participant stream, as on Meet. Names are not on the wire: they come from the DOM (`dom.ts`).
 *
 * The lifecycle comes from the call's connections, never from the URL (Discord is a single-page app
 * and the user browses while in a call): the oldest open voice socket (`*.discord.media`) says which
 * channel and which user this is (client op 0), and the oldest live `RTCPeerConnection` is the call.
 * Anything opened while they are open (Go Live has its own socket and connection) is ignored. The
 * session starts when the call connection is connected or delivers its first participant track, and
 * ends when it closes and no connection for the same channel appears within `CONTINUE_MS`.
 *
 * Read-only: the page's frames, peer connections and receivers (DAVE decryption runs there) are never
 * touched, and nothing is defined on `window`. Client op 0/7 carry the voice `token` and `session_id`:
 * they are read only through `identityOf`/`resumeOf` (ids only) and never stored, logged or emitted.
 * Nothing here may throw into the page: every hook is guarded and each kind of failure is logged once.
 */

import type { Adapter, AdapterContext } from "../types";
import type { Directory, EndReason } from "../../../shared/protocol";
import { MicFollower, senderAudioTrack } from "../common/mic";
import { hookWebSockets, type WsWindow } from "../../ws";
import { channelTitle, scanNames } from "./dom";
import {
  DISCORD_HOSTS,
  connectedOf,
  disconnectedOf,
  identityOf,
  isVoiceUrl,
  meetingCode,
  parseVoiceFrame,
  resumeOf,
  speakingOf,
  userOfStreamId,
  type CallIdentity,
} from "./voice";

export const POLL_MS = 1000;
/** After the call connection closes: how long to wait for a new one before the call is over. */
export const CONTINUE_MS = 3000;
/** How often the names are read from the DOM. */
export const NAMES_MS = 3000;
/** How long a new call waits for the core to finish closing the previous one. */
const END_WAIT_MS = 5000;
/** Raw diagnostics seen before the session starts wait for it, within this bound. */
const BACKLOG_MAX = 50;
/**
 * The smallest regions that hold the voice-call UI (the call panel, the video grid); names are read
 * from there only, so avatars of the chat or the member list cannot supply another display name.
 * unverified (desk research); pin at the first live run. Nothing found: the whole document is read.
 */
export const CALL_REGION_SELECTOR = '[class*="voiceCallWrapper"], [class*="callContainer"], [class*="videoGrid"]';

export interface DiscordWindow extends WsWindow {
  addEventListener(type: "pagehide", listener: () => void): void;
}

export interface DiscordEnv {
  win: DiscordWindow;
  /** Where names and the channel title are read (default: the page's document). */
  document?: ParentNode;
  log?: (...args: unknown[]) => void;
}

export function createDiscordAdapter(env?: DiscordEnv): Adapter {
  let session: DiscordSession | null = null;
  return {
    platform: "discord",
    matches: (loc) => (DISCORD_HOSTS as readonly string[]).includes(loc.hostname),
    attach: (ctx) => {
      session = new DiscordSession(env ?? { win: window as unknown as DiscordWindow, document }, ctx);
      session.attach();
    },
  };
}

type DirectoryEntry = Directory["entries"][number];

/** The call's voice socket: `ignored` when a resume proved it belongs to another server. */
interface CallSocket {
  ignored: boolean;
}

const isDead = (pc: RTCPeerConnection): boolean => pc.connectionState === "closed" || pc.connectionState === "failed";
const sameCall = (a: CallIdentity, b: CallIdentity): boolean => a.serverId === b.serverId && a.channelId === b.channelId;

/** The adapter's state on one page (one call at a time; a new call is a new session). */
class DiscordSession {
  private readonly win: DiscordWindow;
  private readonly doc: ParentNode;
  private readonly log: (...args: unknown[]) => void;
  private readonly logged = new Set<string>();
  private readonly mic: MicFollower;
  private readonly report = (kind: string, error: unknown) => {
    if (this.logged.has(kind)) return;
    this.logged.add(kind);
    this.log(`discord: ${kind} failed`, error);
  };

  private active = false;
  private callPc: RTCPeerConnection | null = null;
  private callSocket: CallSocket | null = null;
  /** The close code of the call socket when the server (not the page) closed it; null otherwise. */
  private dropped: number | null = null;
  private extraPcSaid = false;

  /** Where this call is and who we are: the latest client op 0. */
  private identity: CallIdentity | null = null;
  /** The identity the running session started with (null until one is known). */
  private sessionIdentity: CallIdentity | null = null;
  private title = "";
  /** Every user id the call has shown (op 11, track owners); kept after they leave: transcripts need names. */
  private readonly known = new Set<string>();
  private readonly names = new Map<string, string>();
  /** What the daemon was last sent per participant (JSON), so a directory event carries changes only. */
  private readonly sent = new Map<string, string>();

  private readonly users = new Map<string, { stream: string; track: MediaStreamTrack }>();
  private streamCount = 0;
  /** Participant tracks that arrived before the session started. */
  private held: { userId: string; track: MediaStreamTrack }[] = [];
  private backlog: { t: number; kind: string; data: unknown }[] = [];

  private continueTimer: ReturnType<typeof setTimeout> | null = null;
  /** Set when this adapter ended a call, until the core has closed it. */
  private waitingSince: number | null = null;
  private waitTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    env: DiscordEnv,
    private readonly ctx: AdapterContext,
  ) {
    this.win = env.win;
    this.doc = env.document ?? document;
    this.log = env.log ?? ((...args) => console.warn("[pleed]", ...args));
    this.mic = new MicFollower(ctx);
  }

  attach(): void {
    this.ctx.onPeerConnection((pc) => this.guard("peer connection", () => this.watch(pc)));
    hookWebSockets(this.win, (url) => (isVoiceUrl(url) ? this.openSocket() : null), this.log);
    this.win.addEventListener("pagehide", () => this.guard("pagehide", () => this.pageClosed()));
    setInterval(() => this.guard("poll", () => this.everySecond()), POLL_MS);
    setInterval(() => this.guard("names", () => this.readDom()), NAMES_MS);
  }

  private guard(kind: string, fn: () => void): void {
    try {
      fn();
    } catch (error) {
      this.report(kind, error);
    }
  }

  // ---- voice socket --------------------------------------------------------------------

  /** A voice socket opened: the first one is the call's; one opened while it is open is Go Live's. */
  private openSocket() {
    if (this.callSocket !== null) return null;
    const socket: CallSocket = { ignored: false };
    this.callSocket = socket;
    this.dropped = null;
    // A reconnect or a switch keeps what it knows (the session decides); a new call starts empty.
    if (!this.active && this.continueTimer === null) this.forgetCall();
    return {
      onMessage: (data: unknown) => this.guard("message", () => this.onMessage(socket, data)),
      onSend: (data: unknown) => this.guard("send", () => this.onSend(socket, data)),
      // The page's close() frees the call slot at once: its close event comes after the handshake, and Discord opens
      // the next call socket (channel switch, reconnect) before that. What the closing socket still says is not the call's.
      onClosing: () =>
        this.guard("closing", () => {
          socket.ignored = true;
          if (this.callSocket !== socket) return;
          this.callSocket = null;
          this.dropped = null;
        }),
      onClose: ({ code, byPage }: { code: number; byPage: boolean }) =>
        this.guard("close", () => {
          if (this.callSocket !== socket) return;
          this.callSocket = null;
          this.dropped = byPage ? null : code;
        }),
    };
  }

  private forgetCall(): void {
    this.identity = null;
    this.known.clear();
    this.names.clear();
    this.backlog = [];
  }

  private onSend(socket: CallSocket, data: unknown): void {
    if (socket.ignored) return;
    const frame = parseVoiceFrame(data);
    if (!frame) return;
    const identity = identityOf(frame);
    if (identity) {
      this.onIdentity(identity);
      return;
    }
    const resumed = resumeOf(frame);
    if (resumed !== null && this.identity !== null && resumed !== this.identity.serverId) {
      socket.ignored = true; // a resume of a session on another server: not the call we know
      this.report("resume of another server", resumed);
    }
  }

  private onIdentity(next: CallIdentity): void {
    this.identity = next;
    if (!this.active) return;
    if (this.sessionIdentity === null) {
      this.sessionIdentity = next;
      return;
    }
    if (sameCall(this.sessionIdentity, next)) return;
    // The user moved to another channel: the old call is over, the new one starts with the next connection.
    this.cancelContinue();
    this.forgetCall();
    this.identity = next;
    this.end("left");
    this.tryStart();
  }

  private onMessage(socket: CallSocket, data: unknown): void {
    if (socket.ignored) return;
    const frame = parseVoiceFrame(data);
    if (!frame) return;
    const speaking = speakingOf(frame);
    if (speaking) {
      this.raw("discord.voice", { op: 5, user_id: speaking.userId, ssrc: speaking.ssrc });
      return;
    }
    const connected = connectedOf(frame);
    if (connected) {
      for (const id of connected) {
        this.known.add(id);
        this.raw("discord.voice", { op: 11, user_id: id });
      }
      this.flushDirectory();
      return;
    }
    const left = disconnectedOf(frame);
    if (left !== null) {
      this.raw("discord.voice", { op: 13, user_id: left });
      this.dropUser(left);
    }
  }

  // ---- peer connection -----------------------------------------------------------------

  private watch(pc: RTCPeerConnection): void {
    if (this.callPc !== null && !isDead(this.callPc)) {
      if (!this.extraPcSaid) {
        this.extraPcSaid = true;
        this.raw("discord.extra_pc", {});
      }
      return; // Go Live (or anything else) while a call connection is live
    }
    this.callPc = pc;
    pc.addEventListener("track", (event) => this.guard("track", () => this.onTrack(pc, event)));
    pc.addEventListener("connectionstatechange", () => this.guard("pc state", () => this.onPcState(pc)));
    // A connection for the same channel continues the call; a different one was settled by the new identity.
    if (this.continueTimer !== null) this.cancelContinue();
    this.tryStart();
  }

  private onPcState(pc: RTCPeerConnection): void {
    if (pc !== this.callPc) return;
    if (pc.connectionState === "connected") this.tryStart();
    else if (isDead(pc)) this.callEnded();
  }

  private onTrack(pc: RTCPeerConnection, event: RTCTrackEvent): void {
    if (pc !== this.callPc || event.track?.kind !== "audio") return;
    const owner = userOfStreamId(event.streams?.[0]?.id ?? "");
    if (owner === null) return; // padding and default tracks carry no user
    this.known.add(owner.userId);
    if (this.active) {
      this.recordUser(owner.userId, event.track);
      this.flushDirectory();
      return;
    }
    if (!this.held.some((h) => h.track === event.track)) this.held.push({ userId: owner.userId, track: event.track });
    this.tryStart();
  }

  // ---- session -------------------------------------------------------------------------

  /** Starts when the call connection is connected or has delivered a participant track. */
  private tryStart(): void {
    if (this.active || this.callPc === null || isDead(this.callPc)) return;
    if (this.callPc.connectionState === "connected" || this.held.length > 0) this.begin();
  }

  private begin(): void {
    if (this.ctx.sessionId() !== null && this.waitingSince !== null) {
      this.waitForCore(); // the previous call is still finishing its recorders: the core would hand back its session
      return;
    }
    this.active = true;
    this.waitingSince = null;
    this.mic.reset();
    this.users.clear();
    this.streamCount = 0;
    this.sent.clear();
    this.sessionIdentity = this.identity;
    const id = this.identity;
    this.title = id ? channelTitle(this.doc, id.serverId, id.channelId) : "";
    this.ctx.startSession({ meeting_code: id ? meetingCode(id) : "", title: this.title });
    const held = this.held;
    this.held = [];
    for (const { userId, track } of held) {
      if (track.readyState === "live") this.guard("track", () => this.recordUser(userId, track));
    }
    this.readNames();
    this.flushDirectory();
    for (const raw of this.backlog) this.ctx.emit({ type: "raw", t: raw.t, kind: raw.kind, data: raw.data });
    this.backlog = [];
    this.mic.follow(senderAudioTrack(this.callPc ? [this.callPc] : [], this.report)); // a mic that is already on is recorded from the start
  }

  /** Starts the new call once the core has closed the previous one (or after a bound). */
  private waitForCore(): void {
    if (this.waitTimer !== null) return;
    this.waitTimer = setInterval(
      () =>
        this.guard("start", () => {
          if (this.ctx.sessionId() !== null && this.ctx.now() - (this.waitingSince ?? 0) < END_WAIT_MS) return;
          if (this.waitTimer !== null) clearInterval(this.waitTimer);
          this.waitTimer = null;
          this.waitingSince = null;
          this.tryStart();
        }),
      100,
    );
  }

  private end(reason: EndReason): void {
    if (this.callPc !== null && isDead(this.callPc)) this.callPc = null;
    this.held = [];
    if (!this.active) return;
    this.active = false;
    this.mic.reset();
    this.users.clear();
    this.sessionIdentity = null;
    this.waitingSince = this.ctx.now();
    this.ctx.endSession(reason);
  }

  private pageClosed(): void {
    this.cancelContinue();
    this.end("page_closed");
  }

  /** The call connection closed or failed: the call goes on only if a connection for it appears soon. */
  private callEnded(): void {
    this.held = [];
    if (!this.active) {
      this.callPc = null;
      return;
    }
    for (const { stream } of this.users.values()) this.ctx.stopTrack(stream); // their tracks are dead with the connection
    this.users.clear();
    if (this.continueTimer === null) this.continueTimer = setTimeout(() => this.guard("end", () => this.leave()), CONTINUE_MS);
  }

  /** No new connection came: the call is over. A server-closed voice socket is told to the popup. */
  private leave(): void {
    this.continueTimer = null;
    const code = this.dropped;
    this.end("left");
    if (code !== null) this.ctx.notice("discord_dropped", code);
  }

  private cancelContinue(): void {
    if (this.continueTimer !== null) clearTimeout(this.continueTimer);
    this.continueTimer = null;
  }

  // ---- participant streams -------------------------------------------------------------

  /** `track` is `userId`'s stream now: a new track replaces the one before it; the same track again is nothing. */
  private recordUser(userId: string, track: MediaStreamTrack): void {
    const current = this.users.get(userId);
    if (current?.track === track) return;
    if (current) this.ctx.stopTrack(current.stream);
    this.users.delete(userId);
    const stream = `p${this.streamCount++}`;
    this.ctx.recordTrack(stream, "participant", track, userId);
    this.users.set(userId, { stream, track });
    track.addEventListener("ended", () => this.guard("track end", () => this.dropUser(userId, track)));
  }

  /** The user left (op 13) or their track ended (`track` given): stop their stream if it is still the current one. */
  private dropUser(userId: string, track?: MediaStreamTrack): void {
    const current = this.users.get(userId);
    if (!current || (track !== undefined && current.track !== track)) return;
    this.users.delete(userId);
    this.ctx.stopTrack(current.stream);
  }

  // ---- participants --------------------------------------------------------------------

  private entryOf(id: string): DirectoryEntry {
    const name = this.names.get(id);
    const base = name === undefined ? { participant: id } : { participant: id, name };
    return id === this.sessionIdentity?.userId ? { ...base, is_self: true } : base;
  }

  /** Sends the participants that are new or changed since the last directory event. */
  private flushDirectory(): void {
    if (!this.active) return; // kept; the session sends a snapshot when it starts
    const ids = new Set(this.known);
    if (this.sessionIdentity?.userId) ids.add(this.sessionIdentity.userId);
    const entries: DirectoryEntry[] = [];
    for (const id of ids) {
      const entry = this.entryOf(id);
      const json = JSON.stringify(entry);
      if (this.sent.get(id) === json) continue;
      this.sent.set(id, json);
      entries.push(entry);
    }
    if (entries.length) this.ctx.emit({ type: "directory", t: this.ctx.now(), entries });
  }

  /** The call UI's regions, else the whole document (unverified selector: see CALL_REGION_SELECTOR). The first region to show a user names them. */
  private readNames(): void {
    const regions = [...this.doc.querySelectorAll(CALL_REGION_SELECTOR)];
    const found = new Map<string, string>();
    for (const root of regions.length > 0 ? regions : [this.doc]) {
      for (const { userId, name } of scanNames(root)) if (!found.has(userId)) found.set(userId, name);
    }
    for (const [userId, name] of found) this.names.set(userId, name);
  }

  /** Every few seconds: names (a rename shows up as a directory upsert) and a title that was not there at the start. */
  private readDom(): void {
    if (!this.active) return;
    this.readNames();
    this.flushDirectory();
    const id = this.sessionIdentity;
    if (this.title === "" && id) {
      const title = channelTitle(this.doc, id.serverId, id.channelId);
      if (title !== "") {
        this.title = title;
        this.ctx.emit({ type: "title", t: this.ctx.now(), title });
      }
    }
  }

  /** A diagnostic payload: sent at once during a call, kept (bounded) for the session otherwise. */
  private raw(kind: string, data: unknown): void {
    const t = this.ctx.now();
    if (this.active) {
      this.ctx.emit({ type: "raw", t, kind, data });
      return;
    }
    this.backlog.push({ t, kind, data });
    if (this.backlog.length > BACKLOG_MAX) this.backlog.shift();
  }

  // ---- poller --------------------------------------------------------------------------

  private everySecond(): void {
    const pc = this.callPc;
    if (pc === null) return;
    if (isDead(pc)) {
      if (this.active && this.continueTimer === null) this.callEnded(); // the state event was missed
      return;
    }
    this.tryStart(); // connected without an event
    if (this.active) this.mic.follow(senderAudioTrack([pc], this.report));
  }
}
