/**
 * Read-only WebSocket hook. A platform adapter that needs a page's socket traffic (the Telemost
 * and Discord adapters read their rosters and speaking signals from it) asks `hookWebSockets` to
 * watch the sockets whose address it recognises. The hooked class is a subclass of the native one
 * (like the `RTCPeerConnection` hook in the core): the page gets the same constructor contract,
 * `instanceof`, constants and `name`; every call goes to the native implementation first, its
 * return value and exceptions are the page's, and the tap only observes afterwards. A tap that
 * throws is logged (once per kind of callback) and never reaches the page.
 *
 * A window is hooked once, however many adapters or cores run on it: later calls only add their
 * watcher. Nothing here sends, edits or drops a message.
 */

export interface SocketClose {
  code: number;
  reason: string;
  /** The page called `close()` (as opposed to the server, the network or the browser). */
  byPage: boolean;
}

export interface SocketTap {
  /** A message arrived from the server (`MessageEvent.data`, whatever type it is). */
  onMessage?(data: unknown): void;
  /** The page sent this data; called after the native `send` returned. */
  onSend?(data: unknown): void;
  onClose?(close: SocketClose): void;
  /** The page called `close()` and it was accepted: the socket is closing, its close event comes later. */
  onClosing?(): void;
}

/** The window feature the hook needs (the real `window`, or a fake in tests). */
export interface WsWindow {
  WebSocket?: typeof WebSocket;
}

type Watch = (url: string) => SocketTap | null;

interface Hooked {
  watchers: Set<Watch>;
  /** Callback kinds already logged for this window. */
  said: Set<string>;
}

/** One entry per hooked window; its class carries `__pleed`. */
const hooked = new WeakMap<object, Hooked>();

interface SocketState {
  taps: SocketTap[];
  byPage: boolean;
}
const sockets = new WeakMap<object, SocketState>();
/** Windows whose WebSocket another copy of this code had hooked (said once). */
const foreign = new WeakSet<object>();

/** Watch the page's WebSockets: `watch` is asked once per new socket with its address, and
 *  returns the tap for it, or null to leave that socket alone. Never throws. */
export function hookWebSockets(win: WsWindow, watch: Watch, log: (...args: unknown[]) => void): void {
  try {
    const existing = hooked.get(win);
    if (existing) {
      existing.watchers.add(watch);
      return;
    }
    const Native = win.WebSocket;
    // A class hooked by another copy of this code (a Firefox extension reload leaves the old
    // content script in the page) is kept as it is: its watchers are that copy's.
    if (!Native) return;
    if ((Native as { __pleed?: true }).__pleed) {
      if (!foreign.has(win)) {
        foreign.add(win);
        log("websocket hook not installed: the page's WebSocket is already hooked by another copy of pleed");
      }
      return;
    }
    const state: Hooked = { watchers: new Set([watch]), said: new Set() };
    hooked.set(win, state);
    win.WebSocket = hookedClass(Native, state, log);
  } catch (error) {
    log("websocket hook not installed", error);
  }
}

function hookedClass(Native: typeof WebSocket, state: Hooked, log: (...args: unknown[]) => void): typeof WebSocket {
  /** Runs a tap callback; its failure is logged once per kind and stays out of the page. */
  const guard = (kind: string, fn: () => void): void => {
    try {
      fn();
    } catch (error) {
      if (state.said.has(kind)) return;
      state.said.add(kind);
      try {
        log(`websocket tap ${kind} failed`, error);
      } catch {
        // a logger that throws loses the message, not the page
      }
    }
  };

  class HookedWebSocket extends Native {
    static readonly __pleed = true;

    constructor(...args: ConstructorParameters<typeof WebSocket>) {
      super(...args);
      const url = String(args[0]);
      const taps: SocketTap[] = [];
      for (const watch of state.watchers) {
        guard("watch", () => {
          const tap = watch(url);
          if (tap) taps.push(tap);
        });
      }
      if (taps.length === 0) return;
      const socket: SocketState = { taps, byPage: false };
      sockets.set(this, socket);
      this.addEventListener("message", (event) => {
        for (const tap of taps) guard("onMessage", () => tap.onMessage?.((event as MessageEvent).data));
      });
      this.addEventListener("close", (event) => {
        const { code, reason } = event as CloseEvent;
        for (const tap of taps) guard("onClose", () => tap.onClose?.({ code, reason, byPage: socket.byPage }));
      });
    }

    override send(...args: Parameters<WebSocket["send"]>): void {
      super.send(...args);
      const socket = sockets.get(this);
      if (socket) for (const tap of socket.taps) guard("onSend", () => tap.onSend?.(args[0]));
    }

    override close(...args: Parameters<WebSocket["close"]>): void {
      const socket = sockets.get(this);
      const before = socket?.byPage ?? false;
      if (socket) socket.byPage = true; // before: the close event may be dispatched inside the call
      try {
        super.close(...args);
        if (socket) for (const tap of socket.taps) guard("onClosing", () => tap.onClosing?.());
      } catch (error) {
        if (socket) socket.byPage = before; // refused (a bad code): nothing changed
        throw error;
      }
    }
  }
  Object.defineProperty(HookedWebSocket, "name", { value: "WebSocket" });
  return HookedWebSocket;
}
