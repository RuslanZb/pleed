import { describe, expect, it, vi } from "vitest";
import { hookWebSockets, type SocketClose, type SocketTap, type WsWindow } from "../src/page/ws";
import { FakeWebSocket } from "./fakes";

const URL_A = "wss://voice.example/socket";

function setup() {
  const win: WsWindow = { WebSocket: FakeWebSocket as unknown as typeof WebSocket };
  const log = vi.fn();
  const hook = (watch: (url: string) => SocketTap | null) => hookWebSockets(win, watch, log);
  const open = (url = URL_A, protocols?: string | string[]) => {
    const Hooked = win.WebSocket as unknown as new (url: string, protocols?: string | string[]) => FakeWebSocket;
    return new Hooked(url, protocols);
  };
  return { win, log, hook, open };
}

describe("hookWebSockets", () => {
  it("hooked class keeps the native contract", () => {
    const { win, hook, open } = setup();
    hook(() => null);
    expect(win.WebSocket).not.toBe(FakeWebSocket);
    const socket = open(URL_A, ["p"]);
    expect(socket.url).toBe(URL_A);
    expect(socket.protocols).toEqual(["p"]);
    expect(socket).toBeInstanceOf(FakeWebSocket);
    expect(win.WebSocket!.name).toBe("WebSocket");
    expect(win.WebSocket!.OPEN).toBe(1);
  });

  it("watch is asked once per socket with its url; null means untouched", () => {
    const { hook, open } = setup();
    const watch = vi.fn(() => null);
    hook(watch);
    const socket = open("wss://other.example/x");
    expect(watch).toHaveBeenCalledTimes(1);
    expect(watch).toHaveBeenCalledWith("wss://other.example/x");
    socket.deliver("m");
    socket.send("s");
    socket.serverClose(1006, "gone");
    expect(watch).toHaveBeenCalledTimes(1);
    expect(socket.sent).toEqual(["s"]);
    // untouched: no listeners of ours on the socket
    expect(Object.keys(socket.listeners)).toEqual([]);
  });

  it("onMessage sees every message and the page's onmessage still gets it", () => {
    const { hook, open } = setup();
    const seen: unknown[] = [];
    hook(() => ({ onMessage: (data) => void seen.push(data) }));
    const socket = open();
    const page: unknown[] = [];
    socket.onmessage = (event) => void page.push(event.data);
    socket.deliver("one");
    socket.deliver({ op: 5 });
    expect(seen).toEqual(["one", { op: 5 }]);
    expect(page).toEqual(["one", { op: 5 }]);
  });

  it("send reaches the native send first; its exception is the page's; onSend sees the data after", () => {
    const order: string[] = [];
    class Recording extends FakeWebSocket {
      override send(data: unknown): void {
        order.push(`native:${String(data)}`);
        super.send(data);
      }
    }
    const win: WsWindow = { WebSocket: Recording as unknown as typeof WebSocket };
    hookWebSockets(win, () => ({ onSend: (data) => void order.push(`tap:${String(data)}`) }), vi.fn());
    const socket = new (win.WebSocket as unknown as new (url: string) => FakeWebSocket)(URL_A);
    socket.send("a");
    expect(order).toEqual(["native:a", "tap:a"]);

    socket.throwOnSend = new Error("socket is closed");
    expect(() => socket.send("b")).toThrow("socket is closed");
    expect(order).toEqual(["native:a", "tap:a", "native:b"]); // the tap did not see a failed send
  });

  it("onClose reports byPage true after the page called close, false for a server close", () => {
    const { hook, open } = setup();
    const closes: SocketClose[] = [];
    hook(() => ({ onClose: (close) => void closes.push(close) }));
    const byPage = open();
    byPage.close(1000, "bye");
    const byServer = open();
    byServer.serverClose(4004, "auth failed");
    expect(closes).toEqual([
      { code: 1000, reason: "bye", byPage: true },
      { code: 4004, reason: "auth failed", byPage: false },
    ]);
  });

  it("onClosing fires when the page's close() is accepted, before the close event; a refused close() and a server close do not fire it", () => {
    class Refusing extends FakeWebSocket {
      override close(code = 1005): void {
        if (code === 9999) throw new Error("InvalidAccessError");
        super.close(code);
      }
    }
    const win: WsWindow = { WebSocket: Refusing as unknown as typeof WebSocket };
    const seen: string[] = [];
    hookWebSockets(win, () => ({ onClosing: () => void seen.push("closing"), onClose: () => void seen.push("close") }), vi.fn());
    const make = () => new (win.WebSocket as unknown as new (url: string) => Refusing)(URL_A);
    const byPage = make();
    byPage.deferClose = true;
    byPage.close(1000);
    expect(seen).toEqual(["closing"]); // the close event is still to come
    byPage.finishClose();
    expect(seen).toEqual(["closing", "close"]);
    const refused = make();
    expect(() => refused.close(9999)).toThrow("InvalidAccessError");
    make().serverClose(4004, "");
    expect(seen).toEqual(["closing", "close", "close"]);
  });

  it("a refused close() keeps what an earlier close() of the page had set", () => {
    class Lingering extends FakeWebSocket {
      // closing takes a while: the close event comes later, from the server's side
      override close(code = 1005): void {
        if (code === 9999) throw new Error("InvalidAccessError");
        this.readyState = 2;
      }
    }
    const win: WsWindow = { WebSocket: Lingering as unknown as typeof WebSocket };
    const closes: SocketClose[] = [];
    hookWebSockets(win, () => ({ onClose: (close) => void closes.push(close) }), vi.fn());
    const socket = new (win.WebSocket as unknown as new (url: string) => Lingering)(URL_A);
    socket.close(1000);
    expect(() => socket.close(9999)).toThrow("InvalidAccessError");
    socket.serverClose(1000, "");
    expect(closes).toEqual([{ code: 1000, reason: "", byPage: true }]);
  });

  it("a refused close() on a socket the page never closed stays a server close", () => {
    class Refusing extends FakeWebSocket {
      override close(): void {
        throw new Error("InvalidAccessError");
      }
    }
    const win: WsWindow = { WebSocket: Refusing as unknown as typeof WebSocket };
    const closes: SocketClose[] = [];
    hookWebSockets(win, () => ({ onClose: (close) => void closes.push(close) }), vi.fn());
    const socket = new (win.WebSocket as unknown as new (url: string) => Refusing)(URL_A);
    expect(() => socket.close()).toThrow();
    socket.serverClose(1006, "");
    expect(closes).toEqual([{ code: 1006, reason: "", byPage: false }]);
  });

  it("a class hooked by another copy is left alone and said once per window", () => {
    class Other extends FakeWebSocket {
      static readonly __pleed = true;
    }
    const win: WsWindow = { WebSocket: Other as unknown as typeof WebSocket };
    const log = vi.fn();
    const watch = vi.fn(() => null);
    hookWebSockets(win, watch, log);
    hookWebSockets(win, watch, log);
    expect(win.WebSocket).toBe(Other);
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0]![0])).toContain("already hooked");
    const other: WsWindow = { WebSocket: Other as unknown as typeof WebSocket };
    hookWebSockets(other, watch, log);
    expect(log).toHaveBeenCalledTimes(2); // another window, its own mention
  });

  it("a throwing tap never throws into the page", () => {
    const { hook, open, log } = setup();
    const boom = () => {
      throw new Error("tap bug");
    };
    hook(() => ({ onMessage: boom, onSend: boom, onClose: boom }));
    const socket = open();
    const page: unknown[] = [];
    socket.onmessage = (event) => void page.push(event.data);
    expect(() => socket.deliver("m1")).not.toThrow();
    expect(() => socket.deliver("m2")).not.toThrow();
    expect(page).toEqual(["m1", "m2"]);
    expect(() => socket.send("s1")).not.toThrow();
    expect(() => socket.send("s2")).not.toThrow();
    expect(socket.sent).toEqual(["s1", "s2"]);
    expect(() => socket.serverClose(1006, "")).not.toThrow();
    expect(log).toHaveBeenCalledTimes(3); // once per kind: message, send, close
  });

  it("a watch that throws leaves the socket untouched and logs", () => {
    const { hook, open, log } = setup();
    hook(() => {
      throw new Error("bad url parse");
    });
    const socket = open();
    expect(() => socket.send("x")).not.toThrow();
    expect(socket.sent).toEqual(["x"]);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it("hooking twice keeps one wrapper and both watchers", () => {
    const { win, hook, open } = setup();
    const first: unknown[] = [];
    const second: unknown[] = [];
    hook(() => ({ onMessage: (data) => void first.push(data) }));
    const wrapper = win.WebSocket;
    hook(() => ({ onMessage: (data) => void second.push(data) }));
    expect(win.WebSocket).toBe(wrapper);
    expect(Object.getPrototypeOf(win.WebSocket)).toBe(FakeWebSocket); // not a chain of subclasses
    open().deliver("m");
    expect(first).toEqual(["m"]);
    expect(second).toEqual(["m"]);
  });

  it("does nothing on a window without WebSocket", () => {
    const win: WsWindow = {};
    expect(() => hookWebSockets(win, () => null, vi.fn())).not.toThrow();
    expect(win.WebSocket).toBeUndefined();
  });
});
