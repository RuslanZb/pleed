/** What the background keeps in extension storage: the pairing token and the daemon's extension config. */

import { DaemonError, type DaemonClient, type ExtensionConfig } from "./api";
import { DEFAULT_DAEMON_URL, PROTOCOL_VERSION, type StartMode } from "../shared/protocol";

/** The slice of `chrome.storage.*` used here; tests pass an in-memory one. */
export interface KeyValueStore {
  get(keys: string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string[]): Promise<void>;
}

export const chromeLocalStore = (): KeyValueStore => chrome.storage.local;
/** Cleared when the browser closes: for state that only makes sense while it runs. */
export const chromeSessionStore = (): KeyValueStore => chrome.storage.session;

const TOKEN = "token";
const BASE_URL = "baseUrl";
const CONFIG = "extensionConfig";

export interface Auth {
  baseUrl: string;
  token: string | null;
}

export async function loadAuth(store: KeyValueStore): Promise<Auth> {
  const stored = await store.get([TOKEN, BASE_URL]);
  return {
    baseUrl: typeof stored[BASE_URL] === "string" ? stored[BASE_URL] : DEFAULT_DAEMON_URL,
    token: typeof stored[TOKEN] === "string" && stored[TOKEN] !== "" ? stored[TOKEN] : null,
  };
}

export const saveToken = (store: KeyValueStore, token: string): Promise<void> => store.set({ [TOKEN]: token });
export const clearToken = (store: KeyValueStore): Promise<void> => store.remove([TOKEN]);

/** Until the daemon has been asked once: every supported platform on, ask first, nothing excluded. */
export const DEFAULT_CONFIG: ExtensionConfig = {
  protocol: PROTOCOL_VERSION,
  platforms: {
    meet: { enabled: true, start: "ask" },
    telemost: { enabled: true, start: "ask" },
    discord: { enabled: true, start: "ask" },
    zoom: { enabled: true, start: "ask" },
  },
  exclude: [],
};

function isConfig(value: unknown): value is ExtensionConfig {
  if (typeof value !== "object" || value === null) return false;
  const { protocol, platforms, exclude } = value as Record<string, unknown>;
  if (typeof protocol !== "number") return false;
  if (typeof platforms !== "object" || platforms === null) return false;
  const platformsOk = Object.values(platforms).every(
    (p) =>
      typeof p === "object" && p !== null && typeof (p as { enabled?: unknown }).enabled === "boolean" &&
      typeof (p as { start?: unknown }).start === "string",
  );
  return platformsOk && Array.isArray(exclude) && exclude.every((x) => typeof x === "string");
}

/** The last config the daemon gave (the page core needs `exclude` even when the daemon is down). */
export async function loadConfig(store: KeyValueStore): Promise<ExtensionConfig> {
  const stored = (await store.get([CONFIG]))[CONFIG];
  return isConfig(stored) ? stored : DEFAULT_CONFIG;
}

/** Asks the daemon and caches the answer. Throws what the client throws; the cache stays as it was. */
export async function refreshConfig(api: DaemonClient, store: KeyValueStore): Promise<ExtensionConfig> {
  const config = await api.extensionConfig();
  if (!isConfig(config)) throw new DaemonError("server", "malformed extension config");
  await store.set({ [CONFIG]: config });
  return config;
}

export function enabledPlatforms(config: ExtensionConfig): string[] {
  return Object.entries(config.platforms)
    .filter(([, p]) => p.enabled)
    .map(([name]) => name);
}

/**
 * The body for `PUT /v1/settings` after switching a platform on or off: the plain settings
 * object, without the keys the daemon keeps read-only (`hooks`). Null when the daemon has no
 * such platform.
 */
export function withPlatformEnabled(
  reply: SettingsBase,
  platform: string,
  enabled: boolean,
): Record<string, unknown> | null {
  return withPlatformField(reply, platform, { enabled });
}

/** Same contract as `withPlatformEnabled`, for the platform's start mode (`always` | `ask` | `manual`). */
export function withPlatformStart(reply: SettingsBase, platform: string, start: StartMode): Record<string, unknown> | null {
  return withPlatformField(reply, platform, { start });
}

type SettingsBase = { settings: Record<string, unknown>; readonly: string[] };

function withPlatformField(reply: SettingsBase, platform: string, change: Record<string, unknown>): Record<string, unknown> | null {
  const platforms = reply.settings.platforms as Record<string, Record<string, unknown>> | undefined;
  const current = platforms?.[platform];
  if (!platforms || !current) return null;
  const body: Record<string, unknown> = {
    ...reply.settings,
    platforms: { ...platforms, [platform]: { ...current, ...change } },
  };
  for (const key of reply.readonly) delete body[key];
  return body;
}
