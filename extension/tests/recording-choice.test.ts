import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONFIG_RETRY_START_MS } from "../src/content/relay";
import type { ConfigReply } from "../src/shared/messages";
import { makeRig, track } from "./page-helpers";

const CODE = "12345678901234";
const ATTEMPT = "badc0ffee0ddf00d1234567890abcdef";
const GUEST = "Стенограмма · Учебный pleed";
const settings = (start: string): ConfigReply => ({
  paired: true, platforms: { telemost: { enabled: true, start, choose_recorder: true, guest_available: true } }, exclude: [],
});

beforeEach(() => vi.useFakeTimers({ now: 1796374800000 }));
afterEach(() => vi.useRealTimers());

describe("Telemost recording chooser", () => {
  it.each(["always", "ask", "manual"])("captures nothing in %s until explicit personal confirmation", async (mode) => {
    const rig = makeRig({ platform: "telemost", config: settings(mode) });
    const send = rig.runtime.sendMessage.bind(rig.runtime);
    vi.spyOn(rig.runtime, "sendMessage").mockImplementation((message) =>
      message.kind === "personal_start" ? Promise.resolve({ attempt: ATTEMPT }) : send(message));
    const session = await rig.join("", CODE);
    rig.page.ctx().recordTrack("mic", "mic", track("sender"));
    rig.page.ctx().recordTrack("mix", "lane", track("receiver"));
    await rig.flush();
    expect(rig.relay.status()?.state).toBe("choose");
    expect(rig.banners).toEqual([]);
    expect(rig.choices).toHaveLength(1);
    expect(rig.runtime.forwarded).toEqual([]);
    expect(rig.recorders.started).toEqual([]);
    expect(rig.runtime.command({ kind: "record_start" })).toEqual({ ok: false });
    rig.runtime.command({ kind: "record_personal" });
    await rig.flush();
    expect(rig.recorders.started.map((entry) => entry.track.id)).toEqual(["sender", "receiver"]);
    expect(rig.choices[0]?.closed).toBe(true);
    expect(rig.runtime.forwarded).toContainEqual({ kind: "events", session, events: [
      expect.objectContaining({ type: "session_start", recording_role: "personal", recording_attempt: ATTEMPT }),
    ] });

    expect(rig.runtime.command({ kind: "record_stop" })).toEqual({ ok: true });
    await rig.flush();
    expect(rig.runtime.forwarded.filter((m) => m.kind === "chunk").map((m) => m.data)).toEqual(["final", "final"]);
    expect(rig.runtime.eventTypes.at(-1)).toBe("session_end");
  });

  it("invites the bot from the offer only after an action and leaves personal capture off", async () => {
    const rig = makeRig({ platform: "telemost", config: settings("ask") });
    await rig.join("", CODE);
    await rig.addStream();
    expect(rig.runtime.forwarded).toEqual([]);
    const offer = rig.choices[0]!;
    expect(offer.options.guestAvailable).toBe(true);
    await expect(offer.options.onChoose("guest")).resolves.toEqual({ ok: true });
    expect(rig.runtime.forwarded.map(({ kind }) => kind)).toEqual(["prepare_recording_choice", "invite_guest"]);
    expect(rig.recorders.started).toEqual([]);
    expect(offer.closed).toBe(true);
  });

  it("confirms personal recording from the offer after preparing the local daemon", async () => {
    const rig = makeRig({ platform: "telemost", config: settings("ask") });
    const send = rig.runtime.sendMessage.bind(rig.runtime);
    vi.spyOn(rig.runtime, "sendMessage").mockImplementation((message) => {
      const sent = send(message);
      return message.kind === "personal_start" ? Promise.resolve({ attempt: ATTEMPT }) : sent;
    });
    await rig.join("", CODE);
    rig.page.ctx().recordTrack("mix", "lane", track("receiver"));
    expect(rig.runtime.forwarded).toEqual([]);
    await expect(rig.choices[0]!.options.onChoose("personal")).resolves.toEqual({ ok: true });
    await rig.flush();
    expect(rig.runtime.forwarded.slice(0, 2).map(({ kind }) => kind)).toEqual(["prepare_recording_choice", "personal_start"]);
    expect(rig.recorders.started.map((entry) => entry.track.id)).toEqual(["receiver"]);
  });

  it("can dismiss the offer while the daemon starts without sending the invitation", async () => {
    const rig = makeRig({ platform: "telemost", config: settings("ask") });
    const send = rig.runtime.sendMessage.bind(rig.runtime);
    let prepared = () => {};
    vi.spyOn(rig.runtime, "sendMessage").mockImplementation((message) => message.kind === "prepare_recording_choice"
      ? new Promise((resolve) => { prepared = () => resolve({ ok: true }); })
      : send(message));
    await rig.join("", CODE);
    const offer = rig.choices[0]!;
    const invite = offer.options.onChoose("guest");
    offer.options.onDismiss();
    prepared();
    await expect(invite).resolves.toEqual({ ok: false, error: "call_changed" });
    expect(rig.runtime.forwarded).toEqual([]);
    expect(offer.closed).toBe(true);
    expect(rig.relay.status()?.state).toBe("choose");
  });

  it("skips the offer for an excluded call", async () => {
    const rig = makeRig({ platform: "telemost", config: { ...settings("ask"), exclude: [CODE] } });
    await rig.join("", CODE);
    expect(rig.relay.status()?.state).toBe("excluded");
    expect(rig.choices).toEqual([]);
  });

  it("does not capture while Telemost policy is unknown", async () => {
    const rig = makeRig({ platform: "telemost", config: "fail" });
    await rig.join("", CODE);
    expect(rig.choices).toEqual([]);
    await rig.addStream();
    expect(rig.recorders.started).toEqual([]);
    rig.runtime.config = settings("always");
    await vi.advanceTimersByTimeAsync(CONFIG_RETRY_START_MS);
    expect(rig.relay.status()?.state).toBe("choose");
    expect(rig.recorders.started).toEqual([]);
  });

  it("requires a trusted start and the expected self identity, and records only the remote lane", async () => {
    const rig = makeRig({
      platform: "telemost", config: { ...settings("always"), recorder: { attempt: ATTEMPT, code: CODE, name: GUEST } },
    });
    await rig.join("", CODE);
    expect(rig.choices).toEqual([]);
    rig.page.ctx().recordTrack("mic", "mic", track("sender"));
    rig.page.ctx().recordTrack("mix", "lane", track("receiver"));
    expect(rig.runtime.command({ kind: "guest_start" })).toMatchObject({ ok: false });
    rig.page.ctx().emit({ type: "directory", t: Date.now(), entries: [{ participant: "g", name: GUEST, is_self: true }] });
    await rig.flush();
    rig.runtime.command({ kind: "guest_start" }, { id: rig.runtime.id, url: rig.win.location.href, tab: {} });
    expect(rig.recorders.started).toEqual([]);
    expect(rig.runtime.command({ kind: "guest_start" })).toMatchObject({ ok: true });
    await rig.flush();
    expect(rig.recorders.started.map((entry) => entry.track.id)).toEqual(["receiver"]);
    expect(rig.runtime.eventTypes).not.toContain("consent");
    rig.page.ctx().emit({ type: "directory", t: Date.now(), entries: [{ participant: "g", name: "Other", is_self: true }] });
    await rig.flush();
    expect(rig.runtime.command({ kind: "guest_status" })).toEqual({ failure: true, drained: true });
  });
});
