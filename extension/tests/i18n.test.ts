import { describe, expect, it } from "vitest";
import { pickLang, sessionStateText, stateText, strings, t } from "../src/popup/i18n";

describe("i18n", () => {
  it("picks ru for Russian UI languages and en otherwise", () => {
    expect(pickLang("ru")).toBe("ru");
    expect(pickLang("ru-RU")).toBe("ru");
    expect(pickLang("en-US")).toBe("en");
    expect(pickLang("de")).toBe("en");
    expect(pickLang(undefined)).toBe("en");
  });

  it("has every key in both languages", () => {
    expect(Object.keys(strings.ru).sort()).toEqual(Object.keys(strings.en).sort());
    for (const lang of ["en", "ru"] as const) {
      for (const [key, value] of Object.entries(strings[lang])) {
        expect(value, `${lang}.${key}`).not.toBe("");
      }
    }
  });

  it("the empty-state copy names every platform that has an adapter, in both languages", () => {
    const platforms = { en: ["Google Meet", "Telemost", "Discord", "Zoom"], ru: ["Google Meet", "Телемост", "Discord", "Zoom"] };
    for (const lang of ["en", "ru"] as const) {
      for (const key of ["sub_no_call", "sessions_none"] as const) {
        for (const name of platforms[lang]) expect(strings[lang][key], `${lang}.${key}`).toContain(name);
      }
    }
    expect(strings.en.sub_no_call).toBe("Open a call in Google Meet, Telemost, Discord or Zoom to record it.");
    expect(strings.ru.sub_no_call).toBe("Откройте звонок в Google Meet, Телемосте, Discord или Zoom, чтобы записать его.");
  });

  it("fills placeholders", () => {
    expect(t("en", "protocol_extension", { daemon: 3, extension: 1 })).toContain("3");
    expect(t("ru", "protocol_extension", { daemon: 3, extension: 1 })).toContain("3");
  });
});

describe("state text", () => {
  it("protocol mismatch shows update hint: the popup says which side to update", () => {
    expect(stateText({ kind: "protocol", update: "extension", daemon: 2 }, "en")).toMatch(/update the extension/i);
    expect(stateText({ kind: "protocol", update: "daemon", daemon: 0 }, "en")).toMatch(/update the daemon/i);
    expect(stateText({ kind: "protocol", update: "extension", daemon: 2 }, "ru")).toMatch(/обнов.*расширение/i);
    expect(stateText({ kind: "protocol", update: "daemon", daemon: 0 }, "ru")).toMatch(/обнов.*фоновую программу pleed/i); // the Russian UI never says «демон»
  });

  it("covers every state", () => {
    expect(stateText({ kind: "ok", version: "0.1.0" }, "en")).toContain("0.1.0");
    expect(stateText({ kind: "unpaired" }, "en")).toMatch(/pair/i);
    expect(stateText({ kind: "unreachable" }, "en")).toMatch(/not running|unreachable|not reachable/i);
    expect(stateText({ kind: "forbidden" }, "en")).not.toBe("");
    expect(stateText({ kind: "error", status: 500 }, "en")).toContain("500");
  });
});

describe("session states", () => {
  it("every daemon state has a translation in both languages", () => {
    for (const state of ["recording", "ended", "queued", "processing", "done", "failed"]) {
      expect(sessionStateText(state, "en")).not.toMatch(/session_state_/);
      expect(sessionStateText(state, "ru")).not.toBe(state);
    }
    expect(sessionStateText("done", "ru")).toBe("готово");
  });

  it("an unknown state is shown as it is", () => {
    expect(sessionStateText("brand_new", "ru")).toBe("brand_new");
  });

  it("has the lost-audio and incomplete flags in both languages", () => {
    expect(t("ru", "session_flag_lost_audio")).toMatch(/звук/);
    expect(t("en", "session_flag_incomplete")).toBe("incomplete");
  });
});
