/**
 * Host permissions the manifest asks for and the browser has not granted. Firefox treats host
 * permissions as optional and does not grant ones that an update adds, so after an upgrade the
 * content scripts silently never run on a new platform. The background computes the missing set
 * (badge, popup); the popup asks the user to grant it.
 */

import { platformOfHost } from "./protocol";

/** The `chrome.permissions` calls used here (Chrome and Firefox alike); a fake in tests. */
export interface PermissionsApi {
  contains(query: { origins: string[] }): Promise<boolean>;
}

export interface PermissionEvents {
  onAdded: { addListener(listener: () => void): void };
  onRemoved: { addListener(listener: () => void): void };
}

/** What a host-permission pattern is for: a call platform, or the pleed app on this computer. */
export type OriginKind = string; // a platform id ("meet", "zoom", …) or "daemon"
export const DAEMON_KIND = "daemon";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** `https://*.zoom.us/*` -> "zoom", `http://127.0.0.1:47811/*` -> "daemon", anything else -> null. */
export function originKind(pattern: string): OriginKind | null {
  const match = /^[a-z*]+:\/\/([^/]*)/i.exec(pattern);
  if (!match) return null;
  const host = (match[1] ?? "").replace(/:\d+$/, "").toLowerCase();
  if (LOOPBACK.has(host)) return DAEMON_KIND;
  // `*.zoom.us` stands for any subdomain: check a concrete one.
  return platformOfHost(host.startsWith("*.") ? `www.${host.slice(2)}` : host);
}

/** The platform of a tab's URL, or null (not a call site, or not a URL). */
export function platformOfUrl(url: string | undefined): string | null {
  try {
    return url ? platformOfHost(new URL(url).hostname) : null;
  } catch {
    return null;
  }
}

/** The kinds (platforms, then the daemon) behind a list of origins, each once, in manifest order. */
export function kindsOf(origins: readonly string[]): OriginKind[] {
  const kinds: OriginKind[] = [];
  for (const origin of origins) {
    const kind = originKind(origin);
    if (kind && !kinds.includes(kind)) kinds.push(kind);
  }
  return kinds;
}

/** Firefox has no ports in match patterns (such a pattern matches no URL), so `http://127.0.0.1:47811/*`
 *  can never be reported as granted there. The daemon is reached through its CORS check instead. */
const hasPort = (pattern: string) => /^[a-z*]+:\/\/[^/]*:\d+(\/|$)/i.test(pattern);

/**
 * Every origin of the manifest's `host_permissions` that the browser reports as not granted. An
 * origin the browser cannot judge (`contains` throws) is not reported, with a warning in the console:
 * nagging cannot fix it. `ignorePorts` (Firefox) leaves out patterns with a port.
 */
export async function missingOrigins(
  permissions: PermissionsApi,
  manifest: { host_permissions?: string[] },
  options: { ignorePorts?: boolean } = {},
): Promise<string[]> {
  const wanted = [...new Set(manifest.host_permissions ?? [])].filter((origin) => !(options.ignorePorts && hasPort(origin)));
  const checks = await Promise.all(
    wanted.map((origin) =>
      permissions.contains({ origins: [origin] }).then(
        (granted) => granted,
        (error: unknown) => {
          console.warn(`pleed: cannot tell whether ${origin} is granted:`, error);
          return true;
        },
      ),
    ),
  );
  return wanted.filter((_, i) => !checks[i]);
}

/** Calls `onChange` whenever the browser grants or revokes a permission. */
export function watchPermissions(events: Partial<PermissionEvents> | undefined, onChange: () => void): void {
  events?.onAdded?.addListener(onChange);
  events?.onRemoved?.addListener(onChange);
}
