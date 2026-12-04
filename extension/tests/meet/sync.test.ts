import { describe, expect, it, vi } from "vitest";
import { SYNC_RE, decodeSyncText, hookSync } from "../../src/page/adapters/meet/sync";
import { extractFacts } from "../../src/page/adapters/meet/collections";
import { SPACE, syncResponse } from "./encode";

const SYNC_URL = "https://meet.google.com/$rpc/google.rtc.meetings.v1.MeetingSpaceService/SyncMeetingSpaceCollections";
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** The adapter's reporter (it logs each kind once); here it only collects. */
function guardLog() {
  const logs: [string, unknown][] = [];
  return { logs, log: (kind: string, error: unknown) => void logs.push([kind, error]) };
}

describe("sync response", () => {
  it("sync response base64 parsed", () => {
    const text = syncResponse([{ device: `${SPACE}/12`, name: "Me Example", self: true }]);
    const facts = extractFacts(decodeSyncText(`${text}\n`)!);
    expect(facts.users).toEqual([{ device: `${SPACE}/12`, name: "Me Example", self: true }]);
  });

  it("accepts unpadded and URL-safe base64; refuses what is not base64", () => {
    expect(decodeSyncText("AQID")).toEqual(Uint8Array.from([1, 2, 3]));
    expect(decodeSyncText("AQI")).toEqual(Uint8Array.from([1, 2]));
    expect(decodeSyncText("-_8")).toEqual(Uint8Array.from([0xfb, 0xff]));
    expect(decodeSyncText("{\"json\": true}")).toBeNull();
    expect(decodeSyncText("")).toBeNull();
  });

  it("matches the RPC by its name", () => {
    expect(SYNC_RE.test(SYNC_URL)).toBe(true);
    expect(SYNC_RE.test("https://meet.google.com/$rpc/x/ResolveMeetingSpace")).toBe(false);
  });
});

describe("fetch hook", () => {
  it("hands Meet its own response untouched and reads a clone", async () => {
    const response = new Response("AQID", { status: 200 });
    const original = vi.fn(async () => response);
    const win = { fetch: original as unknown as typeof fetch };
    const seen: [string, string][] = [];
    hookSync(win, (text, via) => void seen.push([text, via]), guardLog().log);
    expect(win.fetch).not.toBe(original);

    const got = await win.fetch(SYNC_URL, { method: "POST" });
    expect(got).toBe(response); // the very same object
    expect(await got.text()).toBe("AQID"); // Meet can still read the body
    await settle();
    expect(seen).toEqual([["AQID", "fetch"]]);
    expect(original).toHaveBeenCalledWith(SYNC_URL, { method: "POST" });
  });

  it("reads Request and URL inputs, ignores other calls", async () => {
    const win = { fetch: (async () => new Response("AQID")) as unknown as typeof fetch };
    const seen: string[] = [];
    hookSync(win, (_text, via) => void seen.push(via), guardLog().log);
    await win.fetch(new Request(SYNC_URL));
    await win.fetch(new URL(SYNC_URL));
    await win.fetch("https://meet.google.com/other");
    await settle();
    expect(seen).toEqual(["fetch", "fetch"]);
  });

  it("a failing fetch rejects for Meet as before, and is reported, not thrown", async () => {
    const error = new TypeError("network");
    const win = { fetch: (async () => Promise.reject(error)) as unknown as typeof fetch };
    const { logs, log } = guardLog();
    hookSync(win, () => undefined, log);
    await expect(win.fetch(SYNC_URL)).rejects.toBe(error);
    await expect(win.fetch(SYNC_URL)).rejects.toBe(error);
    await settle();
    expect(logs.map(([kind]) => kind)).toEqual(["sync.read", "sync.read"]);
  });

  it("a handler that throws never reaches Meet", async () => {
    const response = new Response("AQID");
    const win = { fetch: (async () => response) as unknown as typeof fetch };
    const { logs, log } = guardLog();
    hookSync(win, () => {
      throw new Error("boom");
    }, log);
    await expect(win.fetch(SYNC_URL)).resolves.toBe(response);
    await settle();
    expect(logs.map(([kind]) => kind)).toEqual(["sync.handler"]);
  });

  it("keeps `this` as Meet called it", async () => {
    let self: unknown = "unset";
    const win = {
      fetch: function (this: unknown) {
        self = this; // eslint-disable-line @typescript-eslint/no-this-alias
        return Promise.resolve(new Response(""));
      } as unknown as typeof fetch,
    };
    hookSync(win, () => undefined, guardLog().log);
    const bare = win.fetch;
    await bare("https://meet.google.com/x");
    expect(self).toBeUndefined();
  });
});

describe("XHR hook", () => {
  class FakeXHR {
    responseType: XMLHttpRequestResponseType = "";
    responseText = "";
    listeners: Record<string, (() => void)[]> = {};
    sent: unknown[] = [];
    opened: unknown[] = [];
    open(...args: unknown[]) {
      this.opened = args;
    }
    send(body?: unknown) {
      this.sent.push(body);
    }
    addEventListener(type: string, listener: () => void) {
      (this.listeners[type] ??= []).push(listener);
    }
    load(text: string) {
      this.responseText = text;
      for (const listener of this.listeners.load ?? []) listener();
    }
  }

  it("reads text responses of the sync RPC, passes every call through", () => {
    const win = { XMLHttpRequest: FakeXHR as unknown as typeof XMLHttpRequest };
    const seen: [string, string][] = [];
    hookSync(win, (text, via) => void seen.push([text, via]), guardLog().log);
    const xhr = new FakeXHR();
    xhr.open("POST", SYNC_URL, true);
    xhr.send("body");
    expect(xhr.opened).toEqual(["POST", SYNC_URL, true]);
    expect(xhr.sent).toEqual(["body"]);
    xhr.load("AQID");
    expect(seen).toEqual([["AQID", "xhr"]]);

    const other = new FakeXHR();
    other.open("GET", "https://meet.google.com/other");
    other.send();
    other.load("x");
    expect(seen).toHaveLength(1);
  });

  it("skips binary response types without throwing", () => {
    const win = { XMLHttpRequest: FakeXHR as unknown as typeof XMLHttpRequest };
    const seen: string[] = [];
    const { logs, log } = guardLog();
    hookSync(win, (text) => void seen.push(text), log);
    const xhr = new FakeXHR();
    xhr.responseType = "arraybuffer";
    xhr.open("POST", SYNC_URL);
    xhr.send();
    expect(() => xhr.load("ignored")).not.toThrow();
    expect(seen).toEqual([]);
    expect(logs).toEqual([]); // not an error, only a format this version does not read

    const broken = new FakeXHR();
    Object.defineProperty(broken, "responseText", {
      get() {
        throw new Error("InvalidStateError");
      },
    });
    broken.open("POST", SYNC_URL);
    broken.send();
    expect(() => broken.listeners.load![0]!()).not.toThrow();
    expect(logs.map(([kind]) => kind)).toEqual(["sync.xhr"]);
  });

  it("a window without fetch or XHR is left alone", () => {
    expect(() => hookSync({}, () => undefined, guardLog().log)).not.toThrow();
  });
});
