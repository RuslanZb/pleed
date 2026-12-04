import { describe, expect, it } from "vitest";
import { DaemonError, type DaemonClient } from "../src/background/api";
import {
  DEFAULT_CONFIG,
  clearToken,
  enabledPlatforms,
  loadAuth,
  loadConfig,
  refreshConfig,
  saveToken,
  withPlatformEnabled,
  withPlatformStart,
} from "../src/background/settings";
import { SUPPORTED_PLATFORMS } from "../src/shared/protocol";
import { memoryStore } from "./helpers";

const configBody = { protocol: 1, platforms: { meet: { enabled: true, start: "ask" } }, exclude: ["1:1", "Secret"] };
const fakeApi = (config: unknown) => ({ extensionConfig: async () => config }) as unknown as DaemonClient;

describe("auth storage", () => {
  it("defaults to the local daemon with no token", async () => {
    const auth = await loadAuth(memoryStore());
    expect(auth).toEqual({ baseUrl: "http://127.0.0.1:47811", token: null });
  });

  it("saves and clears the token", async () => {
    const store = memoryStore();
    await saveToken(store, "tok");
    expect((await loadAuth(store)).token).toBe("tok");
    await clearToken(store);
    expect((await loadAuth(store)).token).toBeNull();
  });
});

describe("extension config", () => {
  it("keeps the exclude list for the page core", async () => {
    const store = memoryStore();
    const config = await refreshConfig(fakeApi(configBody), store);
    expect(config.exclude).toEqual(["1:1", "Secret"]);
    expect(await loadConfig(store)).toEqual(config);
  });

  it("falls back to the last good config when the daemon is down", async () => {
    const store = memoryStore();
    await refreshConfig(fakeApi(configBody), store);
    const down = { extensionConfig: async () => Promise.reject(new DaemonError("unreachable", "down")) } as unknown as DaemonClient;
    await expect(refreshConfig(down, store)).rejects.toMatchObject({ kind: "unreachable" });
    expect((await loadConfig(store)).exclude).toEqual(["1:1", "Secret"]);
  });

  it("without any config yet nothing is excluded and every supported platform asks first", async () => {
    expect(await loadConfig(memoryStore())).toEqual(DEFAULT_CONFIG);
    expect(DEFAULT_CONFIG.platforms.meet).toEqual({ enabled: true, start: "ask" });
    expect(DEFAULT_CONFIG.platforms.telemost).toEqual({ enabled: true, start: "ask" });
    expect(DEFAULT_CONFIG.platforms.discord).toEqual({ enabled: true, start: "ask" });
    expect(DEFAULT_CONFIG.platforms.zoom).toEqual({ enabled: true, start: "ask" });
    expect(Object.keys(DEFAULT_CONFIG.platforms)).toEqual([...SUPPORTED_PLATFORMS]);
  });

  it("a malformed reply is refused and does not overwrite the cache", async () => {
    const store = memoryStore();
    await refreshConfig(fakeApi(configBody), store);
    await expect(refreshConfig(fakeApi({ nonsense: 1 }), store)).rejects.toBeInstanceOf(DaemonError);
    expect((await loadConfig(store)).exclude).toEqual(["1:1", "Secret"]);
  });

  it("enabledPlatforms lists what is on", () => {
    expect(enabledPlatforms({ ...DEFAULT_CONFIG, platforms: { meet: { enabled: false, start: "ask" } } })).toEqual([]);
    expect(enabledPlatforms(DEFAULT_CONFIG)).toEqual(["meet", "telemost", "discord", "zoom"]);
  });
});

describe("platform toggle body", () => {
  const reply = {
    settings: {
      platforms: { meet: { enabled: true, start: "ask" } },
      recording: { exclude: ["x"] },
      hooks: { run: "echo hi", webhook: "" },
    },
    readonly: ["hooks"],
  };

  it("flips only the one flag and leaves out the read-only keys", () => {
    const body = withPlatformEnabled(reply, "meet", false);
    expect(body).toEqual({
      platforms: { meet: { enabled: false, start: "ask" } },
      recording: { exclude: ["x"] },
    });
    expect(reply.settings.platforms.meet.enabled).toBe(true); // the input is not mutated
  });

  it("is null for a platform the daemon does not know", () => {
    expect(withPlatformEnabled(reply, "zoom", true)).toBeNull();
  });
});

describe("platform start body", () => {
  const reply = {
    settings: {
      platforms: { meet: { enabled: true, start: "ask" }, zoom: { enabled: false, start: "manual" } },
      recording: { exclude: ["x"] },
      hooks: { run: "echo hi", webhook: "" },
    },
    readonly: ["hooks"],
  };

  it("sets only that platform's start and keeps every other key", () => {
    expect(withPlatformStart(reply, "meet", "always")).toEqual({
      platforms: { meet: { enabled: true, start: "always" }, zoom: { enabled: false, start: "manual" } },
      recording: { exclude: ["x"] },
    });
    expect(reply.settings.platforms.meet.start).toBe("ask"); // the input is not mutated
  });

  it("drops the read-only keys", () => {
    expect(withPlatformStart(reply, "zoom", "ask")).not.toHaveProperty("hooks");
  });

  it("is null for a platform the daemon does not know", () => {
    expect(withPlatformStart(reply, "discord", "always")).toBeNull();
  });
});
