// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { showConsentBanner, type BannerResult } from "../src/content/consent";
import { pickLang } from "../src/shared/lang";
import { MAX_BUFFER_MS } from "../src/content/relay";
import { makeRig } from "./page-helpers";

beforeEach(() => {
  vi.useFakeTimers({ now: 1_796_292_930_000 });
});
afterEach(() => {
  vi.useRealTimers();
  document.documentElement.replaceChildren(document.createElement("body"));
});

describe("consent banner", () => {
  const show = (language = "en-US", platform = "meet") => {
    const decisions: BannerResult[] = [];
    const banner = showConsentBanner({ doc: document, language, platform, onDecision: (d) => decisions.push(d) });
    const buttons = [...banner.root.querySelectorAll("button")];
    const checkbox = banner.root.querySelector("input[type=checkbox]") as HTMLInputElement;
    return { banner, decisions, buttons, checkbox };
  };

  it("asks in English, naming the platform, with Yes and No", () => {
    const { banner, buttons } = show("en-US", "zoom");
    expect(banner.root.querySelector("[aria-live]")?.textContent).toBe("Record this Zoom call?");
    expect(buttons.map((b) => b.textContent)).toEqual(["Yes", "No"]);
    expect(banner.root.textContent).toContain("pleed");
  });

  it("asks in Russian when the page language is Russian", () => {
    const { banner, buttons } = show("ru-RU", "zoom");
    expect(banner.root.querySelector("[aria-live]")?.textContent).toBe("Записать этот звонок в Zoom?");
    expect(buttons.map((b) => b.textContent)).toEqual(["Да", "Нет"]);
  });

  it.each([
    ["meet", "Google Meet", "Google Meet"],
    ["zoom", "Zoom", "Zoom"],
    ["discord", "Discord", "Discord"],
    ["telemost", "Telemost", "Телемосте"], // after «в»: the locative
    ["jitsi", "jitsi", "jitsi"],
  ])("names %s as %s (en) and %s after «в» (ru)", (platform, en, ru) => {
    expect(show("en", platform).banner.root.textContent).toContain(`Record this ${en} call?`);
    expect(show("ru", platform).banner.root.textContent).toContain(`Записать этот звонок в ${ru}?`);
  });

  it("is a large card with the pleed mark, an accent border and an accent Yes", () => {
    const { banner, buttons } = show();
    const box = banner.root.querySelector("[role=dialog]") as HTMLElement;
    expect(box.style.width).toBe("360px");
    expect(box.style.borderRadius).toBe("12px");
    expect(box.style.padding).toBe("16px");
    expect(box.style.border).toContain("2px solid");
    expect(box.style.fontSize || box.style.font).toContain("15px");
    expect(box.style.border).toMatch(/#4f46e5|rgb\(79, 70, 229\)/);
    expect(buttons[0]!.style.background).toMatch(/#4f46e5|rgb\(79, 70, 229\)/);
    // the mark: four bars on an accent square, built as DOM nodes
    const mark = banner.root.querySelector("svg")!;
    expect(mark.querySelectorAll("line")).toHaveLength(4);
    expect(mark.querySelector("rect")?.getAttribute("fill")).toBe("#4f46e5");
  });

  it("has an unchecked checkbox with a label, and a hint only while it is checked", () => {
    const { banner, checkbox } = show("en", "meet");
    const label = checkbox.closest("label")!;
    expect(label.textContent).toBe("Always record calls in Google Meet");
    expect(checkbox.checked).toBe(false);
    const hint = [...banner.root.querySelectorAll("div")].find((d) => d.textContent === "You can change this in the extension settings")!;
    expect(hint.hidden).toBe(true);
    checkbox.click();
    expect(hint.hidden).toBe(false);
    checkbox.click();
    expect(hint.hidden).toBe(true);
  });

  it("the checkbox is in Russian too, and keyboard reachable", () => {
    const { banner, checkbox } = show("ru-RU", "telemost");
    expect(checkbox.closest("label")!.textContent).toBe("Всегда записывать звонки в Телемосте");
    expect(banner.root.textContent).toContain("Это можно поменять в настройках расширения");
    expect(checkbox.tabIndex).toBeGreaterThanOrEqual(0);
    expect(checkbox.disabled).toBe(false);
  });

  it("Yes alone is {yes, always:false}; checkbox + Yes is {yes, always:true}", () => {
    const a = show();
    a.buttons[0]!.click();
    expect(a.decisions).toEqual([{ decision: "yes", always: false }]);
    const b = show();
    b.checkbox.click();
    b.buttons[0]!.click();
    expect(b.decisions).toEqual([{ decision: "yes", always: true }]);
  });

  it("checkbox + No is always:false, and so is checkbox + Escape", () => {
    const a = show();
    a.checkbox.click();
    a.buttons[1]!.click();
    expect(a.decisions).toEqual([{ decision: "no", always: false }]);
    const b = show();
    b.checkbox.click();
    b.checkbox.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true }));
    expect(b.decisions).toEqual([{ decision: "no", always: false }]);
  });

  it("answers once: Yes, then the banner is gone", () => {
    const { banner, decisions, buttons } = show();
    buttons[0]!.click();
    buttons[1]!.click();
    expect(decisions).toEqual([{ decision: "yes", always: false }]);
    expect(document.documentElement.contains(banner.host)).toBe(false);
  });

  it("No answers no", () => {
    const { decisions, buttons } = show();
    buttons[1]!.click();
    expect(decisions).toEqual([{ decision: "no", always: false }]);
  });

  it("is keyboard accessible: real focusable buttons, Escape means No", () => {
    const { banner, decisions, buttons } = show();
    for (const button of buttons) {
      expect(button.tagName).toBe("BUTTON");
      expect(button.disabled).toBe(false);
      expect(button.tabIndex).toBeGreaterThanOrEqual(0);
      button.focus();
      expect(banner.root.activeElement).toBe(button);
    }
    expect(banner.root.querySelector("[role=dialog]")?.getAttribute("aria-label")).toContain("Record this Google Meet call?");
    buttons[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true }));
    expect(decisions).toEqual([{ decision: "no", always: false }]);
  });

  it("is a polite dialog, not an alert that would promise a focus move", () => {
    const { banner } = show();
    const dialog = banner.root.querySelector("[role]")!;
    expect(dialog.getAttribute("role")).toBe("dialog");
    expect(banner.root.querySelector("[aria-live]")?.getAttribute("aria-live")).toBe("polite");
    expect(banner.root.querySelector("[aria-live]")?.textContent).toContain("Record this");
  });

  it("does not take focus when it appears", () => {
    const input = document.createElement("input");
    document.body.append(input);
    input.focus();
    show();
    expect(document.activeElement).toBe(input);
  });

  it("keeps the call's bottom control bar clear: fixed in the top right corner", () => {
    const { banner } = show();
    expect(banner.host.style.position).toBe("fixed");
    expect(banner.host.style.top).not.toBe("");
    expect(banner.host.style.bottom).toBe("");
    expect(banner.host.style.right).not.toBe("");
  });

  it("sits in a closed shadow root and loads nothing external", () => {
    const { banner } = show();
    expect(banner.host.shadowRoot).toBeNull(); // the page's scripts cannot reach the buttons
    expect(banner.root.querySelectorAll("link, img, script, iframe, style, [src], [href]")).toHaveLength(0);
    expect(banner.root.innerHTML).not.toMatch(/url\(|https?:/);
  });

  describe("motion", () => {
    const stubMotion = (reduced: boolean) => {
      const animate = vi.fn();
      Object.defineProperty(Element.prototype, "animate", { value: animate, configurable: true, writable: true });
      Object.defineProperty(window, "matchMedia", {
        value: (query: string) => ({ matches: reduced && query.includes("prefers-reduced-motion"), media: query }),
        configurable: true,
        writable: true,
      });
      return animate;
    };
    afterEach(() => {
      delete (Element.prototype as unknown as Record<string, unknown>).animate;
      delete (window as unknown as Record<string, unknown>).matchMedia;
    });

    it("slides in (200 ms) and pulses the glow for about three seconds", () => {
      const animate = stubMotion(false);
      show();
      expect(animate).toHaveBeenCalledTimes(2);
      const [entrance, pulse] = animate.mock.calls.map((c) => c[1] as KeyframeAnimationOptions);
      expect(entrance!.duration).toBe(200);
      expect(Number(pulse!.duration) * Number(pulse!.iterations)).toBeGreaterThanOrEqual(2800);
      expect(Number(pulse!.duration) * Number(pulse!.iterations)).toBeLessThanOrEqual(3200);
    });

    it("does not animate under prefers-reduced-motion: reduce", () => {
      const animate = stubMotion(true);
      show();
      expect(animate).not.toHaveBeenCalled();
    });

    it("does not animate (and does not throw) where the page has no Web Animations", () => {
      expect(() => show()).not.toThrow();
    });

    it("a throwing animate() or matchMedia() never breaks the banner: still shown, clickable, answers", () => {
      Object.defineProperty(Element.prototype, "animate", {
        value: () => {
          throw new Error("keyframes rejected");
        },
        configurable: true,
        writable: true,
      });
      const a = show();
      expect(document.documentElement.contains(a.banner.host)).toBe(true);
      a.buttons[0]!.click();
      expect(a.decisions).toEqual([{ decision: "yes", always: false }]);

      Object.defineProperty(window, "matchMedia", {
        value: () => {
          throw new Error("no matchMedia");
        },
        configurable: true,
        writable: true,
      });
      const b = show();
      expect(document.documentElement.contains(b.banner.host)).toBe(true);
      b.checkbox.click();
      b.buttons[0]!.click();
      expect(b.decisions).toEqual([{ decision: "yes", always: true }]);
    });

    it("a banner that fails to build leaves no host in the document", () => {
      const real = document.createElementNS.bind(document);
      document.createElementNS = () => {
        throw new Error("no svg");
      };
      try {
        expect(() => show()).toThrow("no svg");
      } finally {
        document.createElementNS = real;
      }
      expect(document.documentElement.innerHTML).not.toContain("position: fixed");
      expect(document.documentElement.querySelectorAll("div")).toHaveLength(0);
    });
  });

  it("close() removes it without an answer", () => {
    const { banner, decisions } = show();
    banner.close();
    expect(document.documentElement.contains(banner.host)).toBe(false);
    expect(decisions).toEqual([]);
  });

  it("can be shown before <body> exists (document_start)", () => {
    document.documentElement.replaceChildren();
    const { banner } = show();
    expect(banner.host.parentElement).toBe(document.documentElement);
  });
});

describe("language", () => {
  it("pickLang lives in shared/: Russian tags give ru, everything else en", () => {
    expect(pickLang("ru-RU")).toBe("ru");
    expect(pickLang("en-GB")).toBe("en");
    expect(pickLang(undefined)).toBe("en");
  });

  it("content scripts do not import popup code", () => {
    const dir = join(__dirname, "../src/content");
    for (const file of readdirSync(dir)) {
      expect(readFileSync(join(dir, file), "utf8"), file).not.toMatch(/from\s+["'][./]*\/popup\//);
    }
  });
});

describe("start modes", () => {
  it("always forwards immediately, with no consent event and a REC badge", async () => {
    const rig = makeRig({ mode: "always" });
    await rig.join("Weekly");
    await rig.addStream("s0");
    rig.recorders.chunk(0);
    await rig.flush();
    expect(rig.runtime.forwarded.map((m) => m.kind)).toEqual(["tab_state", "events", "events", "chunk"]);
    expect(rig.runtime.eventTypes).toEqual(["session_start", "stream_added"]);
    expect(rig.runtime.forwarded[0]).toMatchObject({ state: "recording" });
    expect(rig.banners).toHaveLength(0);
  });

  it("stamps the extension's own version into session_start", async () => {
    const rig = makeRig({ mode: "always" });
    await rig.join("Weekly");
    const events = rig.runtime.forwarded.find((m) => m.kind === "events");
    expect(events).toMatchObject({ events: [{ type: "session_start", ext_version: "0.1.0" }] });
  });

  it("ask buffers then flushes on yes in order", async () => {
    const rig = makeRig({ mode: "ask" });
    const id = await rig.join("Weekly");
    await rig.addStream("s0");
    rig.recorders.chunk(0, "AAAA");
    vi.setSystemTime(1_796_292_932_000);
    rig.recorders.chunk(0, "BBBB");
    await rig.flush();

    expect(rig.banners).toHaveLength(1);
    // while waiting only the badge (consent) went out
    expect(rig.runtime.forwarded).toEqual([{ kind: "tab_state", state: "consent" }]);
    expect(rig.relay.status()).toEqual({ platform: "meet", state: "consent" });

    vi.setSystemTime(1_796_292_935_000);
    rig.banners[0]!.options.onDecision({ decision: "yes", always: false });

    const forwarded = rig.runtime.forwarded.slice(1);
    expect(forwarded.map((m) => m.kind)).toEqual(["tab_state", "events", "chunk", "chunk", "events"]);
    expect(forwarded[0]).toMatchObject({ state: "recording" });
    expect(forwarded[1]).toMatchObject({ session: id, events: [{ type: "session_start" }, { type: "stream_added" }] });
    expect(forwarded[2]).toMatchObject({ seq: 0, data: "AAAA", t: 1_796_292_930_000 });
    expect(forwarded[3]).toMatchObject({ seq: 1, data: "BBBB", t: 1_796_292_932_000 });
    expect(forwarded[4]).toMatchObject({
      events: [{ type: "consent", mode: "ask", decision: "yes", t: 1_796_292_935_000, buffered_from: 1_796_292_930_000 }],
    });
    expect(rig.banners[0]!.closed).toBe(true);

    // live from now on
    rig.recorders.chunk(0, "CCCC");
    await rig.flush();
    expect(rig.runtime.forwarded.at(-1)).toMatchObject({ kind: "chunk", seq: 2, data: "CCCC" });
  });

  it("the banner is told the session's platform", async () => {
    const rig = makeRig({ mode: "ask" });
    await rig.join("Weekly");
    expect(rig.banners[0]!.options.platform).toBe("meet");
  });

  it("yes with «always» goes live as usual and asks the background to switch the platform to always", async () => {
    const rig = makeRig({ mode: "ask" });
    await rig.join("Weekly");
    await rig.addStream("s0");
    await rig.flush();
    rig.banners[0]!.options.onDecision({ decision: "yes", always: true });
    await rig.flush();
    expect(rig.relay.status()!.state).toBe("recording");
    const kinds = rig.runtime.forwarded.map((m) => m.kind);
    expect(kinds).toContain("events");
    expect(rig.runtime.forwarded.filter((m) => m.kind === "set_platform_start")).toEqual([
      { kind: "set_platform_start", platform: "meet", start: "always" },
    ]);
    // after the recording was released, not before
    expect(kinds.indexOf("set_platform_start")).toBeGreaterThan(kinds.indexOf("events"));
  });

  it("a late «yes + always» after the session left pending sends nothing and does not go live", async () => {
    const rig = makeRig({ mode: "ask" });
    await rig.join("Weekly");
    await rig.addStream("s0");
    await vi.advanceTimersByTimeAsync(MAX_BUFFER_MS); // the deadline closes the session
    expect(rig.relay.status()!.state).toBe("idle");
    const before = rig.runtime.forwarded.length;
    rig.banners[0]!.options.onDecision({ decision: "yes", always: true });
    await rig.flush();
    expect(rig.runtime.forwarded).toHaveLength(before);
    expect(rig.runtime.forwarded.filter((m) => m.kind === "set_platform_start")).toEqual([]);
    expect(rig.relay.status()!.state).toBe("idle");
  });

  it("set_platform_start goes out only for yes + always", async () => {
    for (const result of [
      { decision: "yes", always: false },
      { decision: "no", always: false },
      { decision: "no", always: true },
    ] as const) {
      const rig = makeRig({ mode: "ask" });
      await rig.join("Weekly");
      rig.banners[0]!.options.onDecision(result);
      await rig.flush();
      expect(rig.runtime.forwarded.filter((m) => m.kind === "set_platform_start"), JSON.stringify(result)).toEqual([]);
    }
  });

  it("ask no discards, nothing reaches the background, recorders stop", async () => {
    const rig = makeRig({ mode: "ask" });
    const id = await rig.join("Weekly");
    await rig.addStream("s0");
    rig.recorders.chunk(0);
    await rig.flush();
    rig.banners[0]!.options.onDecision({ decision: "no", always: false });
    await rig.flush();

    expect(rig.runtime.forwarded).toEqual([
      { kind: "tab_state", state: "consent" },
      { kind: "tab_state", state: null },
    ]);
    expect(rig.recorders.started[0]!.stopped).toBe(true);
    expect(rig.win.fromRelay("stop")).toMatchObject([{ session: id }]);
    rig.recorders.chunk(0); // a late chunk of the stopping recorder goes nowhere
    rig.page.ctx().emit({ type: "title", t: 1, title: "later" });
    await rig.flush();
    expect(rig.runtime.eventTypes).toEqual([]);
    expect(rig.runtime.forwarded.filter((m) => m.kind === "chunk")).toEqual([]);
  });

  it("ask timeout at 10 min discards and stops the recorders", async () => {
    const rig = makeRig({ mode: "ask" });
    await rig.join("Weekly");
    await rig.addStream("s0");
    rig.recorders.chunk(0);
    await rig.flush();
    await vi.advanceTimersByTimeAsync(MAX_BUFFER_MS - 1);
    expect(rig.relay.status()!.state).toBe("consent");
    await vi.advanceTimersByTimeAsync(1);

    expect(rig.runtime.forwarded).toEqual([
      { kind: "tab_state", state: "consent" },
      { kind: "tab_state", state: null },
    ]);
    expect(rig.banners[0]!.closed).toBe(true);
    expect(rig.recorders.started[0]!.stopped).toBe(true);
    expect(rig.relay.status()!.state).toBe("idle");
  });

  it("more than 10 min of buffered chunks stops the recorders and drops the buffer", async () => {
    const rig = makeRig({ mode: "manual" });
    await rig.join("Weekly");
    await rig.addStream("s0");
    rig.recorders.chunk(0);
    await rig.flush();
    vi.setSystemTime(1_796_292_930_000 + MAX_BUFFER_MS + 2000);
    rig.recorders.chunk(0); // its time is more than 10 min after the first buffered item
    await rig.flush();
    expect(rig.recorders.started[0]!.stopped).toBe(true);
    expect(rig.relay.recordStart()).toBe(false); // too late: nothing is left to keep
    expect(rig.runtime.forwarded).toEqual([]);
  });

  it("manual within 10 min keeps the start", async () => {
    const rig = makeRig({ mode: "manual" });
    await rig.join("Weekly");
    await rig.addStream("s0");
    rig.recorders.chunk(0);
    await rig.flush();
    expect(rig.banners).toHaveLength(0); // manual never asks
    expect(rig.relay.status()).toEqual({ platform: "meet", state: "buffering" });
    expect(rig.runtime.forwarded).toEqual([]);

    await vi.advanceTimersByTimeAsync(9 * 60 * 1000);
    expect(rig.runtime.command({ kind: "record_start" })).toEqual({ ok: true });

    const events = rig.runtime.forwarded.find((m) => m.kind === "events");
    expect(events).toMatchObject({ events: [{ type: "session_start", started_at: 1_796_292_930_000 }, { type: "stream_added" }] });
    const consent = rig.runtime.forwarded.flatMap((m) => (m.kind === "events" ? m.events : [])).find((e) => e.type === "consent");
    expect(consent).toMatchObject({ mode: "manual", decision: "yes", buffered_from: 1_796_292_930_000 });
    expect(rig.runtime.forwarded.filter((m) => m.kind === "chunk")).toHaveLength(1);
    expect(rig.relay.status()!.state).toBe("recording");
  });

  it("an unknown start mode is treated as ask", async () => {
    const rig = makeRig({ mode: "surprise" });
    await rig.join("Weekly");
    expect(rig.banners).toHaveLength(1);
  });

  it("the popup's Record answers an open prompt", async () => {
    const rig = makeRig({ mode: "ask" });
    await rig.join("Weekly");
    rig.runtime.command({ kind: "record_start" });
    expect(rig.banners[0]!.closed).toBe(true);
    expect(rig.relay.status()!.state).toBe("recording");
  });

  it("the call ending while the prompt is open leaves nothing behind", async () => {
    const rig = makeRig({ mode: "ask" });
    await rig.join("Weekly");
    await rig.addStream("s0");
    rig.page.ctx().endSession("left");
    await rig.flush();
    expect(rig.banners[0]!.closed).toBe(true);
    expect(rig.runtime.eventTypes).toEqual([]);
    expect(rig.runtime.forwarded.at(-1)).toEqual({ kind: "tab_state", state: null });
  });
});
