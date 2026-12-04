import { describe, expect, it, vi } from "vitest";
import base from "../manifest.base.json";
import { kindsOf, missingOrigins, originKind, platformOfUrl, watchPermissions } from "../src/shared/permissions";
import { fakePermissions } from "./helpers";

describe("which platform an origin pattern is for", () => {
  it.each([
    ["https://meet.google.com/*", "meet"],
    ["https://telemost.yandex.ru/*", "telemost"],
    ["https://telemost.360.yandex.ru/*", "telemost"],
    ["https://ptb.discord.com/*", "discord"],
    ["https://*.zoom.us/*", "zoom"],
    ["http://127.0.0.1:47811/*", "daemon"],
    ["https://example.com/*", null],
    ["not an origin", null],
  ])("%s -> %s", (pattern, kind) => {
    expect(originKind(pattern)).toBe(kind);
  });

  it("every host permission of the real manifest maps to something", () => {
    for (const origin of base.host_permissions) expect(originKind(origin), origin).not.toBeNull();
  });

  it("the platforms of a tab's URL; nothing for a hidden or odd URL", () => {
    expect(platformOfUrl("https://telemost.yandex.ru/j/123")).toBe("telemost");
    expect(platformOfUrl("https://us02web.zoom.us/wc/join/1")).toBe("zoom");
    expect(platformOfUrl(undefined)).toBeNull();
    expect(platformOfUrl("about:blank")).toBeNull();
  });

  it("kindsOf lists each kind once, in order", () => {
    expect(kindsOf(["https://telemost.yandex.ru/*", "https://telemost.360.yandex.ru/*", "http://127.0.0.1:47811/*", "https://discord.com/*"])).toEqual(["telemost", "daemon", "discord"]);
  });
});

describe("missing host permissions", () => {
  it("is every manifest origin the browser has not granted, the daemon's included", async () => {
    const perms = fakePermissions(["https://meet.google.com/*"]);
    expect(await missingOrigins(perms, base)).toEqual(base.host_permissions.filter((o) => o !== "https://meet.google.com/*"));
    expect(await missingOrigins(fakePermissions(["http://127.0.0.1:47811/*"]), base)).not.toContain("http://127.0.0.1:47811/*");
    expect(await missingOrigins(fakePermissions([]), base)).toContain("http://127.0.0.1:47811/*");
  });

  it("is empty when everything is granted (Chrome grants them at install)", async () => {
    expect(await missingOrigins(fakePermissions(base.host_permissions), base)).toEqual([]);
  });

  it("is empty for a manifest without host permissions, and asks each origin once", async () => {
    expect(await missingOrigins(fakePermissions([]), {})).toEqual([]);
    const perms = fakePermissions([]);
    await missingOrigins(perms, { host_permissions: ["https://a.example/*", "https://a.example/*"] });
    expect(perms.asked).toEqual([["https://a.example/*"]]);
  });

  it("does not report an origin the browser cannot judge", async () => {
    const perms = fakePermissions([]);
    perms.throwFor = "https://b.example/*";
    expect(await missingOrigins(perms, { host_permissions: ["https://a.example/*", "https://b.example/*"] })).toEqual(["https://a.example/*"]);
  });

  it("on Firefox an origin with a port is left out (a pattern with a port matches nothing there), on Chrome it is checked", async () => {
    const daemon = "http://127.0.0.1:47811/*";
    expect(await missingOrigins(fakePermissions([]), base, { ignorePorts: true })).not.toContain(daemon);
    expect(await missingOrigins(fakePermissions([]), base, { ignorePorts: true })).toContain("https://meet.google.com/*");
    expect(await missingOrigins(fakePermissions([]), base)).toContain(daemon);
    // so the card cannot stay forever: everything else granted means nothing is missing on Firefox
    expect(await missingOrigins(fakePermissions(base.host_permissions.filter((o) => o !== daemon)), base, { ignorePorts: true })).toEqual([]);
  });

  it("an origin the browser cannot judge is logged once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const perms = fakePermissions([]);
    perms.throwFor = "https://b.example/*";
    await missingOrigins(perms, { host_permissions: ["https://b.example/*"] });
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("watchPermissions calls back on added and removed, and tolerates a browser without the events", () => {
    const perms = fakePermissions([]);
    let calls = 0;
    watchPermissions(perms, () => void calls++);
    perms.grant("https://a.example/*");
    perms.revoke("https://a.example/*");
    expect(calls).toBe(2);
    expect(() => watchPermissions(undefined, () => undefined)).not.toThrow();
    expect(() => watchPermissions({}, () => undefined)).not.toThrow();
  });
});
