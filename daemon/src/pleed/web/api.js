// Talking to the daemon: bearer token from the URL fragment, JSON in and out. The token is kept in this
// origin's localStorage, so every tab, a bookmark and a reopened window share it; the daemon still
// expires it after one hour, and a refused token is forgotten.

import { TOKEN_KEY, tokenAfterRefusal, tokenFromFragment } from "./logic.js";
import { hooks, state } from "./state.js";

export class ApiError extends Error {
  constructor(status, body) {
    super(formatApiError(status, body));
    this.status = status;
    this.body = body;
    this.code = body && typeof body === "object" ? body.error : undefined;
  }
}

// {"error": "invalid", "detail": [{"loc": [...], "msg": "..."}]} -> one readable line.
function formatApiError(status, body) {
  if (!body || typeof body !== "object") return `HTTP ${status}`;
  const detail = body.detail;
  if (Array.isArray(detail)) {
    const lines = detail.map((d) => `${(d.loc || []).join(".")}: ${d.msg}`);
    return lines.join("; ") || String(body.error || `HTTP ${status}`);
  }
  if (typeof detail === "string") return detail;
  return String(body.error || `HTTP ${status}`);
}

// localStorage, or null where the browser blocks it (reading the property can throw).
function browserStorage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

// options: {method, body, headers, meta}; `meta`, when given, gets the answer's `etag`.
export async function api(path, options = {}) {
  const used = state.token;
  if (!used) throw new ApiError(401, { error: "no_token" }); // never send `Bearer null`
  const headers = { ...(options.headers || {}), Authorization: `Bearer ${used}` };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(path, {
    method: options.method || "GET",
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  if (options.meta) options.meta.etag = response.headers.get("ETag");
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (response.status === 401 && used === state.token) {
    // Another tab may have stored a fresh token before its `storage` event reached this one: use it.
    const fresh = tokenAfterRefusal(browserStorage(), used);
    state.token = fresh;
    state.expired = !fresh;
    hooks.accessLost(fresh);
  }
  if (!response.ok) throw new ApiError(response.status, body);
  return body;
}

// `pleed settings` and the extension open /ui/#token=...[&section=...]: keep the token for this
// browser and take it out of the address bar (history, screenshots). Without one in the address, the
// token another tab or an earlier visit kept.
export function readToken() {
  const { token, section } = tokenFromFragment(location.hash);
  if (token) {
    try {
      localStorage.setItem(TOKEN_KEY, token);
    } catch {
      // storage blocked: the token lasts for this page only
    }
    history.replaceState(null, "", location.pathname + location.search + (section ? `#${section}` : ""));
    return token;
  }
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function describeError(error, fallback = "unknown error") {
  return error instanceof Error ? error.message : String(error ?? fallback);
}
