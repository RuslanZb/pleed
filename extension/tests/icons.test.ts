// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { ICON_NAMES } from "../../daemon/src/pleed/web/icons.js";
import { ICONS_USED, icon } from "../src/ui/icons";

describe("icons", () => {
  it("every icon the extension names exists in the settings page's icon set", () => {
    // checkJs is off for icons.js: a renamed icon there would not fail tsc, so this test catches it.
    for (const name of ICONS_USED) expect(ICON_NAMES, name).toContain(name);
  });

  it("builds a stroked SVG that takes the text colour", () => {
    const svg = icon("check", "big");
    expect(svg.tagName.toLowerCase()).toBe("svg");
    expect(svg.getAttribute("class")).toBe("icon big");
    expect(svg.getAttribute("stroke")).toBe("currentColor");
    expect(svg.childElementCount).toBeGreaterThan(0);
  });
});
