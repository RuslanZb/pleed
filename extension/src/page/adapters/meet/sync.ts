/**
 * SyncMeetingSpaceCollections: Meet fetches the participant list over fetch or XHR; the response
 * body is base64 protobuf (same fields as the `collections` channel). The hooks only read a
 * clone: Meet always gets its own response object back, and nothing here may throw into Meet.
 */

export const SYNC_RE = /SyncMeetingSpaceCollections/;
const BASE64_RE = /^[A-Za-z0-9+/_-]+={0,2}$/;

/** `kind` names the failing hook; the adapter logs each kind once. */
export type Report = (kind: string, error: unknown) => void;

export interface SyncWindow {
  fetch?: typeof fetch;
  XMLHttpRequest?: typeof XMLHttpRequest;
}

/** The response text as bytes, or null when it is not base64. */
export function decodeSyncText(text: string): Uint8Array | null {
  const compact = text.replace(/\s+/g, "");
  if (!BASE64_RE.test(compact)) return null;
  const standard = compact.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  if (standard.length % 4 === 1) return null;
  try {
    const binary = atob(standard + "=".repeat((4 - (standard.length % 4)) % 4));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function urlOf(input: unknown): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  const url = (input as { url?: unknown } | null)?.url;
  return typeof url === "string" ? url : "";
}

/** Wrap `fetch` and `XMLHttpRequest` of `win`; `onText` gets each sync response body. `track` is
 *  handed each asynchronous body read (the adapter's `idle` waits for them). */
export function hookSync(
  win: SyncWindow,
  onText: (text: string, via: "fetch" | "xhr") => void,
  report: Report,
  track: (work: Promise<unknown>) => void = () => undefined,
): void {
  const deliver = (text: string, via: "fetch" | "xhr") => {
    try {
      onText(text, via);
    } catch (error) {
      report("sync.handler", error);
    }
  };

  const original = win.fetch;
  if (typeof original === "function") {
    win.fetch = function (this: unknown, ...args: Parameters<typeof fetch>): Promise<Response> {
      const result = original.apply(this, args);
      try {
        if (SYNC_RE.test(urlOf(args[0]))) {
          // Attached before Meet sees the promise, so the clone is taken before Meet reads the body.
          track(
            result
              .then((response) => response.clone().text())
              .then((text) => deliver(text, "fetch"))
              .catch((error: unknown) => report("sync.read", error)),
          );
        }
      } catch (error) {
        report("sync.fetch", error);
      }
      return result;
    } as typeof fetch;
  }

  const XHR = win.XMLHttpRequest;
  if (typeof XHR === "function") {
    const urls = new WeakMap<object, string>();
    const proto = XHR.prototype;
    const open = proto.open;
    const send = proto.send;
    proto.open = function (this: XMLHttpRequest, ...args: unknown[]) {
      try {
        urls.set(this, String(args[1] ?? ""));
      } catch (error) {
        report("sync.xhr", error);
      }
      return (open as (...a: unknown[]) => void).apply(this, args);
    } as typeof proto.open;
    proto.send = function (this: XMLHttpRequest, ...args: unknown[]) {
      try {
        if (SYNC_RE.test(urls.get(this) ?? "")) {
          this.addEventListener("load", () => {
            try {
              // Meet reads text; other response types are not this format and are left alone.
              if (this.responseType === "" || this.responseType === "text") deliver(this.responseText, "xhr");
            } catch (error) {
              report("sync.xhr", error);
            }
          });
        }
      } catch (error) {
        report("sync.xhr", error);
      }
      return (send as (...a: unknown[]) => void).apply(this, args);
    } as typeof proto.send;
  }
}
