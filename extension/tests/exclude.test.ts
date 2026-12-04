import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isExcluded } from "../src/content/relay";

// The daemon's rule (daemon/src/pleed/exclude.py) is tested against the same file.
const CASES_FILE = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "tests", "fixtures", "exclude_cases.json");

interface Case {
  name: string;
  patterns: string[];
  texts: string[];
  excluded: boolean;
}

const cases = JSON.parse(readFileSync(CASES_FILE, "utf8")) as Case[];

describe("exclude rule shared with the daemon", () => {
  it("has the shared cases", () => {
    expect(cases.length).toBeGreaterThanOrEqual(10);
  });

  it.each(cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    expect(isExcluded(c.patterns, ...c.texts)).toBe(c.excluded);
  });
});
