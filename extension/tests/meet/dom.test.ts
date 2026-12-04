// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { callScreen, cleanTitle, meetingCode, scanTiles } from "../../src/page/adapters/meet/dom";
import { MeetDirectory, extractFacts } from "../../src/page/adapters/meet/collections";
import { SPACE, collectionsMessage } from "./encode";

afterEach(() => {
  document.body.replaceChildren();
});

function tile(id: string, name: string | null, self = false): HTMLElement {
  const el = document.createElement("div");
  el.setAttribute("data-participant-id", id);
  if (self) el.setAttribute("data-self-name", "You");
  const inner = document.createElement("div");
  if (name !== null) {
    const span = document.createElement("span");
    span.className = "notranslate";
    span.textContent = `  ${name}  `;
    inner.append(span);
  }
  el.append(inner);
  document.body.append(el);
  return el;
}

describe("DOM tiles", () => {
  it("reads device id, visible name and self from the tiles", () => {
    tile(`${SPACE}/1`, "Alice Example");
    tile(`${SPACE}/1`, "Duplicate tile"); // the same participant twice (grid + sidebar)
    tile(`${SPACE}/2`, null);
    tile(`${SPACE}/3`, "Me Example", true);
    tile("some-other-id", "Not a device");
    tile(`${SPACE}/4`, "y".repeat(100));
    expect(scanTiles(document)).toEqual([
      { device: `${SPACE}/1`, name: "Alice Example", self: false },
      { device: `${SPACE}/2`, self: false },
      { device: `${SPACE}/3`, name: "Me Example", self: true },
      { device: `${SPACE}/4`, name: "y".repeat(80), self: false },
    ]);
  });

  it("dom fallback names when protobuf has none", () => {
    const directory = new MeetDirectory();
    directory.absorb(
      extractFacts(
        collectionsMessage(
          [
            { source: "1", device: `${SPACE}/1` },
            { source: "2", device: `${SPACE}/2` },
          ],
          [{ device: `${SPACE}/2`, name: "From Meet" }],
        ),
      ),
    );
    directory.takeChanges();
    tile(`${SPACE}/1`, "From Tile");
    tile(`${SPACE}/2`, "Other Tile Name");
    directory.absorbDom(scanTiles(document));
    // only the device without a protobuf name takes the tile's name
    expect(directory.takeChanges()).toEqual([{ participant: `${SPACE}/1`, name: "From Tile", sources: ["1"] }]);

    directory.absorbDom(scanTiles(document));
    expect(directory.takeChanges()).toEqual([]); // nothing new

    // a protobuf name, once it comes, wins over the tile
    directory.absorb(extractFacts(collectionsMessage([], [{ device: `${SPACE}/1`, name: "Real Name" }])));
    expect(directory.takeChanges()).toEqual([{ participant: `${SPACE}/1`, name: "Real Name", sources: ["1"] }]);
    directory.absorbDom(scanTiles(document));
    expect(directory.takeChanges()).toEqual([]);
  });

  it("a tile marked as self marks its device", () => {
    const directory = new MeetDirectory();
    tile(`${SPACE}/3`, "Me Example", true);
    directory.absorbDom(scanTiles(document));
    expect(directory.takeChanges()).toEqual([{ participant: `${SPACE}/3`, name: "Me Example", is_self: true }]);
  });
});

describe("title and meeting code", () => {
  it("cleans the Meet decoration off the title", () => {
    const code = "abc-defg-hij";
    expect(cleanTitle("Meet – Weekly sync", code)).toBe("Weekly sync");
    expect(cleanTitle("Meet - Weekly sync", code)).toBe("Weekly sync");
    expect(cleanTitle("Weekly sync - Google Meet", code)).toBe("Weekly sync");
    expect(cleanTitle("Weekly sync – Google Meet", code)).toBe("Weekly sync");
    expect(cleanTitle("  Planning: Q1  ", code)).toBe("Planning: Q1");
  });

  it("a title that is only the meeting code or Meet itself is no title", () => {
    expect(cleanTitle("Meet – abc-defg-hij", "abc-defg-hij")).toBe("");
    expect(cleanTitle("Google Meet", "abc-defg-hij")).toBe("");
    expect(cleanTitle("Meet", "")).toBe("");
    expect(cleanTitle("", "")).toBe("");
  });

  it("takes the meeting code from the path", () => {
    expect(meetingCode("/abc-defg-hij")).toBe("abc-defg-hij");
    expect(meetingCode("/xyz-abcd-efg/")).toBe("xyz-abcd-efg");
    expect(meetingCode("/abcd-efgh-ijk")).toBe("abcd-efgh-ijk");
    expect(meetingCode("/landing")).toBe("");
    expect(meetingCode("/")).toBe("");
    expect(meetingCode("/abc-defg-hijklm")).toBe("");
  });
});

describe("call screen", () => {
  function button(label: { aria?: string; tooltip?: string; text?: string }, tag = "button"): void {
    const el = document.createElement(tag);
    if (tag !== "button") el.setAttribute("role", "button");
    if (label.aria) el.setAttribute("aria-label", label.aria);
    if (label.tooltip) el.setAttribute("data-tooltip", label.tooltip);
    if (label.text) el.textContent = label.text;
    document.body.append(el);
  }

  it("is in_call while the leave control is there, in English and Russian", () => {
    button({ aria: "Turn off microphone" });
    expect(callScreen(document)).toBe("other");
    button({ aria: "Leave call" });
    expect(callScreen(document)).toBe("in_call");
    document.body.replaceChildren();
    button({ aria: "Покинуть видеовстречу" });
    expect(callScreen(document)).toBe("in_call");
    document.body.replaceChildren();
    button({ tooltip: "Leave call" }, "div");
    expect(callScreen(document)).toBe("in_call");
  });

  it("is ended on the post-call screen: rejoin or return-home control and no leave control", () => {
    button({ text: "Rejoin" });
    expect(callScreen(document)).toBe("ended");
    document.body.replaceChildren();
    button({ text: "Return to home screen" });
    expect(callScreen(document)).toBe("ended");
    document.body.replaceChildren();
    button({ text: "Подключиться снова" });
    button({ aria: "Вернуться на главный экран" });
    expect(callScreen(document)).toBe("ended");
  });

  it("a leave control wins over a rejoin control (both present while the page re-renders)", () => {
    button({ aria: "Leave call" });
    button({ text: "Rejoin" });
    expect(callScreen(document)).toBe("in_call");
  });

  it("a container with a long text is not a control, even when the text mentions rejoin", () => {
    button({ text: `Anyone who left can rejoin from the link below. ${"x".repeat(60)}` }, "div");
    expect(callScreen(document)).toBe("other");
    button({ text: "  Rejoin  " });
    expect(callScreen(document)).toBe("ended"); // a short own text still counts
  });

  it("the lobby and an unrelated page are neither", () => {
    expect(callScreen(document)).toBe("other");
    button({ text: "Join now" });
    button({ text: "Ask to join" });
    expect(callScreen(document)).toBe("other");
  });
});
