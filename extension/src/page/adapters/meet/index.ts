/**
 * Google Meet adapter: turns Meet's WebRTC lanes, their CSRCs, the `collections` data channel,
 * the SyncMeetingSpaceCollections responses and the DOM tiles into protocol events, so every
 * utterance is attributed by construction (lane + CSRC → device → name), never from a voice.
 *
 * Participant id = Meet's deviceId (`spaces/<id>/devices/<n>`); its `sources` = its audio CSRCs.
 * Nothing here may throw into Meet's own code: every hook is guarded and each kind of failure is
 * logged once.
 */

import type { Adapter, AdapterContext } from "../types";
import type { EndReason } from "../../../shared/protocol";
import { MeetDirectory, b64encode, extractFacts, inflate, toBytes } from "./collections";
import { ActivityTracker, CSRC_POLL_MS, type CsrcClock } from "./csrc";
import { callScreen, cleanTitle, meetingCode, scanTiles, type TileRoot } from "./dom";
import { Streams } from "./lanes";
import { decodeSyncText, hookSync, type SyncWindow } from "./sync";

export const MIC_POLL_MS = 1000;
export const DOM_POLL_MS = 3000;
/** No live lane and no connected peer connection for this long: the call is over. */
export const NO_MEDIA_MS = 5000;
/** Every lane track muted and the mic gone for this long: the owner left (Zen sends no pagehide). */
export const LEFT_QUIET_MS = 15_000;
/** How long a new call waits for the core to finish closing the previous one. */
const END_WAIT_MS = 5000;
/** Raw payloads seen before the session starts wait for it, within these bounds. */
const BACKLOG_MAX_EVENTS = 200;
const BACKLOG_MAX_CHARS = 2_000_000;
const MAX_RAW_TEXT = 200_000;

export interface MeetWindow extends SyncWindow {
  location: Pick<Location, "pathname">;
  document: TileRoot & { title: string };
  performance?: { timeOrigin: number; now(): number };
  addEventListener(type: "pagehide", listener: () => void): void;
}

export interface MeetEnv {
  win: MeetWindow;
  log?: (...args: unknown[]) => void;
}

export function createMeetAdapter(env?: MeetEnv): Adapter {
  let session: MeetSession | null = null;
  return {
    platform: "meet",
    encodedTap: true,
    matches: (loc) => loc.hostname === "meet.google.com",
    attach: (ctx) => {
      session = new MeetSession(env ?? { win: window as unknown as MeetWindow }, ctx);
      session.attach();
    },
    idle: () => session?.idle() ?? Promise.resolve(),
  };
}

interface PendingRaw {
  t: number;
  kind: string;
  data: unknown;
  size: number;
}

/** The adapter's state on one page (one call at a time; a new call is a new session). */
class MeetSession {
  private readonly win: MeetWindow;
  private readonly log: (...args: unknown[]) => void;
  private readonly logged = new Set<string>();
  private readonly pcs = new Set<RTCPeerConnection>();
  private readonly channels = new WeakSet<object>();
  /** Channel messages are handled in arrival order (inflating is async; the latest mapping wins). */
  private collectionsQueue: Promise<void> = Promise.resolve();
  /** Sync responses being read (`idle` waits for them). */
  private readonly reads = new Set<Promise<unknown>>();
  private readonly directory = new MeetDirectory();
  private readonly activity: ActivityTracker;
  private readonly streams: Streams;
  private readonly report = (kind: string, error: unknown) => {
    if (this.logged.has(kind)) return;
    this.logged.add(kind);
    this.log(`meet: ${kind} failed`, error);
  };
  private active = false;
  /** The meeting code the directory and the raw backlog belong to. */
  private meeting: string | null = null;
  private title = "";
  private quietSince: number | null = null;
  private leftQuietSince: number | null = null;
  /** The meeting code the session started with ("" for a call begun on the new-meeting page). */
  private sessionCode = "";
  private csrcTimer: ReturnType<typeof setInterval> | null = null;
  /** Set when this adapter ended a call, until the core has closed it. */
  private waitingSince: number | null = null;
  private waiting: { receiver: RTCRtpReceiver; track: MediaStreamTrack; mid: string | null }[] = [];
  private waitTimer: ReturnType<typeof setInterval> | null = null;
  private backlog: PendingRaw[] = [];
  private backlogChars = 0;

  constructor(
    env: MeetEnv,
    private readonly ctx: AdapterContext,
  ) {
    this.win = env.win;
    this.log = env.log ?? ((...args) => console.warn("[pleed]", ...args));
    this.activity = new ActivityTracker(this.report);
    this.streams = new Streams(ctx, {
      report: this.report,
      log: this.log,
      onLaneGone: (stream) => this.laneGone(stream),
      perfNow: () => this.clock().perfNow(),
    });
  }

  attach(): void {
    this.ctx.onPeerConnection((pc) => this.guard("peer connection", () => this.watch(pc)));
    hookSync(this.win, (text, via) => this.onSync(text, via), this.report, (work) => {
      this.reads.add(work);
      void work.finally(() => this.reads.delete(work));
    });
    this.win.addEventListener("pagehide", () => this.guard("pagehide", () => this.end("page_closed")));
    setInterval(() => this.guard("mic", () => this.everySecond()), MIC_POLL_MS);
    setInterval(() => this.guard("dom", () => this.everyThreeSeconds()), DOM_POLL_MS);
  }

  private guard(kind: string, fn: () => void): void {
    try {
      fn();
    } catch (error) {
      this.report(kind, error);
    }
  }

  // ---- peer connections ----------------------------------------------------------------

  private watch(pc: RTCPeerConnection): void {
    const session = this; // eslint-disable-line @typescript-eslint/no-this-alias -- the wrapper keeps Meet's `this`
    this.pcs.add(pc);
    pc.addEventListener("track", (event) =>
      this.guard("track", () => {
        if (event.track?.kind === "audio") this.onRemoteAudio(event.receiver, event.track, event.transceiver?.mid ?? null);
      }),
    );
    pc.addEventListener("datachannel", (event) => this.guard("datachannel", () => this.hookChannel(event.channel)));
    const create = pc.createDataChannel;
    if (typeof create === "function") {
      // Meet's own call goes through untouched (an error of it is Meet's); only the hook is guarded.
      pc.createDataChannel = function (this: RTCPeerConnection, ...args: Parameters<RTCPeerConnection["createDataChannel"]>) {
        const channel = create.apply(this, args);
        session.guard("datachannel", () => session.hookChannel(channel));
        return channel;
      };
    }
  }

  private onRemoteAudio(receiver: RTCRtpReceiver, track: MediaStreamTrack, mid: string | null): void {
    if (!this.active && this.ctx.sessionId() !== null && this.waitingSince !== null) {
      // The previous call is still finishing its recorders: the core would hand back its session.
      this.waiting.push({ receiver, track, mid });
      this.waitForCore();
      return;
    }
    const starting = !this.active;
    if (starting) this.begin();
    this.streams.addLane(receiver, track, mid);
    if (starting) this.streams.pollMic(this.pcs); // a mic that is already on is recorded from the start
  }

  /** Starts the new call once the core has closed the previous one (or after a bound). */
  private waitForCore(): void {
    if (this.waitTimer !== null) return;
    this.waitTimer = setInterval(() =>
      this.guard("track", () => {
        const since = this.waitingSince ?? 0;
        if (this.ctx.sessionId() !== null && this.ctx.now() - since < END_WAIT_MS) return;
        if (this.waitTimer !== null) clearInterval(this.waitTimer);
        this.waitTimer = null;
        this.waitingSince = null;
        const lanes = this.waiting;
        this.waiting = [];
        for (const lane of lanes) {
          if (lane.track.readyState === "live") this.onRemoteAudio(lane.receiver, lane.track, lane.mid);
        }
      }),
    100);
  }

  // ---- session -------------------------------------------------------------------------

  private begin(): void {
    this.checkMeeting();
    this.active = true;
    this.quietSince = null;
    this.leftQuietSince = null;
    this.waitingSince = null;
    this.streams.reset();
    this.activity.reset();
    const code = meetingCode(this.win.location.pathname);
    this.sessionCode = code;
    this.title = this.readTitle();
    this.ctx.startSession({ meeting_code: code, title: this.title });
    const known = this.directory.snapshot();
    this.directory.takeChanges();
    if (known.length) this.ctx.emit({ type: "directory", t: this.ctx.now(), entries: known });
    for (const raw of this.backlog) this.ctx.emit({ type: "raw", t: raw.t, kind: raw.kind, data: raw.data });
    this.backlog = [];
    this.backlogChars = 0;
    this.csrcTimer = setInterval(() => this.guard("csrc", () => this.pollCsrc()), CSRC_POLL_MS);
  }

  private end(reason: EndReason): void {
    if (!this.active) return;
    this.active = false;
    if (this.csrcTimer !== null) clearInterval(this.csrcTimer);
    this.csrcTimer = null;
    this.streams.reset();
    this.activity.reset();
    this.waitingSince = this.ctx.now();
    this.ctx.endSession(reason);
  }

  /** Meet is a single-page app: when it moves to another meeting (another code in the path), what
   *  was learnt about the previous one (participants, self device, waiting raw payloads) is
   *  dropped, so a second call never inherits the first call's people. Not during a call. */
  private checkMeeting(): void {
    if (this.active) return;
    const code = meetingCode(this.win.location.pathname);
    if (code === this.meeting) return;
    this.meeting = code;
    this.directory.clear();
    this.backlog = [];
    this.backlogChars = 0;
  }

  private readTitle(): string {
    return cleanTitle(this.win.document.title ?? "", meetingCode(this.win.location.pathname));
  }

  // ---- pollers -------------------------------------------------------------------------

  private pollCsrc(): void {
    const changes = this.activity.poll(this.streams.live(), this.clock());
    if (changes.length) this.ctx.emit({ type: "activity", t: this.ctx.now(), changes });
  }

  /** The clock CSRC stamps are aged on; the emitted `t` stays `ctx.now()` (Date.now(), like chunk t). */
  private clock(): CsrcClock {
    const perf = this.win.performance;
    return perf ? { timeOrigin: perf.timeOrigin, perfNow: () => perf.now() } : { timeOrigin: 0, perfNow: () => this.ctx.now() };
  }

  private laneGone(stream: string): void {
    const change = this.activity.forget(stream);
    if (change) this.ctx.emit({ type: "activity", t: this.ctx.now(), changes: [change] });
  }

  private everySecond(): void {
    for (const pc of this.pcs) if (pc.connectionState === "closed") this.pcs.delete(pc);
    if (!this.active) return;
    this.streams.pollMic(this.pcs);
    this.checkMedia();
  }

  /** Over when no lane is live and no peer connection is (being) connected for a few seconds. */
  private checkMedia(): void {
    // The fallback never runs while the call controls (the leave button) are on the page: a live
    // call where everyone is muted is silent too, and must stay.
    if (this.streams.quiet() && callScreen(this.win.document) !== "in_call") {
      const now = this.ctx.now();
      this.leftQuietSince ??= now;
      if (now - this.leftQuietSince >= LEFT_QUIET_MS) return this.end("left");
    } else this.leftQuietSince = null;
    const alive = (state: RTCPeerConnectionState) => state === "connected" || state === "connecting";
    if (this.streams.live().length > 0 || [...this.pcs].some((pc) => alive(pc.connectionState))) {
      this.quietSince = null;
      return;
    }
    const now = this.ctx.now();
    this.quietSince ??= now;
    if (now - this.quietSince >= NO_MEDIA_MS) this.end("no_media");
  }

  private everyThreeSeconds(): void {
    this.checkMeeting();
    this.directory.absorbDom(scanTiles(this.win.document));
    this.flushDirectory();
    if (!this.active) return;
    // The in-call controls are gone and the post-call screen shows: the owner left. (Zen sends no
    // pagehide and keeps the peer connection, so neither of the other signals comes.)
    if (callScreen(this.win.document) === "ended") return this.end("left");
    const title = this.readTitle();
    const changed = title !== "" && title !== this.title;
    if (changed) this.title = title;
    // A call begun on the new-meeting page has no code; Meet moves to /<code> later.
    const code = this.sessionCode === "" ? meetingCode(this.win.location.pathname) : "";
    if (code) {
      this.sessionCode = code;
      this.meeting = code; // the meeting now: a rejoin keeps the directory (checkMeeting sees no change)
    }
    if (changed || code) {
      this.ctx.emit({ type: "title", t: this.ctx.now(), title: this.title, ...(code ? { meeting_code: code } : {}) });
    }
  }

  // ---- participant data ----------------------------------------------------------------

  private hookChannel(channel: RTCDataChannel): void {
    if (!channel || channel.label !== "collections" || this.channels.has(channel)) return;
    this.channels.add(channel);
    channel.addEventListener("message", (event) =>
      this.guard("collections", () => {
        const data: unknown = event.data;
        this.collectionsQueue = this.collectionsQueue
          .then(() => this.onCollections(data))
          .catch((error: unknown) => this.report("collections", error));
      }),
    );
  }

  /** Resolves when the channel messages and sync responses received so far are handled. */
  async idle(): Promise<void> {
    for (;;) {
      const queue = this.collectionsQueue;
      await Promise.allSettled([queue, ...this.reads]);
      if (queue === this.collectionsQueue && this.reads.size === 0) return;
    }
  }

  private async onCollections(data: unknown): Promise<void> {
    this.checkMeeting();
    if (typeof data === "string") {
      this.raw("meet.collections", { text: data.slice(0, MAX_RAW_TEXT) });
      return;
    }
    const bytes = await toBytes(data);
    if (!bytes) return;
    const payload = await inflate(bytes);
    this.directory.absorb(extractFacts(payload.bytes));
    this.raw("meet.collections", { inflated: payload.inflated, b64: b64encode(payload.bytes) });
    this.flushDirectory();
  }

  private onSync(text: string, via: "fetch" | "xhr"): void {
    this.checkMeeting();
    const bytes = decodeSyncText(text);
    if (bytes) this.directory.absorb(extractFacts(bytes));
    this.raw("meet.sync", { via, text: text.slice(0, MAX_RAW_TEXT) });
    this.flushDirectory();
  }

  private flushDirectory(): void {
    if (!this.active) return; // kept; the session sends a snapshot when it starts
    const entries = this.directory.takeChanges();
    if (entries.length) this.ctx.emit({ type: "directory", t: this.ctx.now(), entries });
  }

  /** A raw payload: sent at once during a call, kept (bounded) for the session otherwise. */
  private raw(kind: string, data: { text?: string; b64?: string } & Record<string, unknown>): void {
    const t = this.ctx.now();
    if (this.active) {
      this.ctx.emit({ type: "raw", t, kind, data });
      return;
    }
    const size = (data.text ?? data.b64 ?? "").length;
    this.backlog.push({ t, kind, data, size });
    this.backlogChars += size;
    while (this.backlog.length > BACKLOG_MAX_EVENTS || this.backlogChars > BACKLOG_MAX_CHARS) {
      this.backlogChars -= this.backlog.shift()!.size; // the oldest go first
    }
  }
}
