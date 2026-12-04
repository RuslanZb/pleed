import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let out: string;

/** Every file below `dir`, as sorted paths relative to it (forward slashes). */
function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .sort();
}

beforeAll(() => {
  out = join(mkdtempSync(join(tmpdir(), "ct-bundle-")), "extension_dist");
  execFileSync("node", ["scripts/bundle.mjs", "--out", out], { cwd: ROOT, stdio: "pipe" });
}, 120_000);

afterAll(() => rmSync(join(out, ".."), { recursive: true, force: true }));

describe("bundle", () => {
  it("copies both targets and VERSION", () => {
    const version = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
    expect(readFileSync(join(out, "VERSION"), "utf8").trim()).toBe(version);
    for (const target of ["chrome", "firefox"]) {
      const manifest = JSON.parse(readFileSync(join(out, target, "manifest.json"), "utf8"));
      expect(manifest.version).toBe(version);
      expect(existsSync(join(out, target, "background.js")), target).toBe(true);
      expect(existsSync(join(out, target, "popup.html")), target).toBe(true);
    }
    expect(JSON.parse(readFileSync(join(out, "chrome", "manifest.json"), "utf8")).key).toBeTruthy();
    expect(
      JSON.parse(readFileSync(join(out, "firefox", "manifest.json"), "utf8")).browser_specific_settings.gecko.id,
    ).toBe("extension@pleed");
  });

  it("stamps each target's build id into its scripts and a BUILD file (the daemon compares it)", () => {
    for (const target of ["chrome", "firefox"]) {
      const id = readFileSync(join(out, target, "BUILD"), "utf8").trim();
      expect(id, target).toMatch(new RegExp(`^${target}-[0-9a-f]{12}$`));
      for (const script of ["background.js", "popup.js"]) {
        const code = readFileSync(join(out, target, script), "utf8");
        expect(code.includes(JSON.stringify(id)), `${target}/${script} carries ${id}`).toBe(true);
        expect(code).not.toContain("@@PLEED_BUILD_ID@@");
      }
    }
    expect(readFileSync(join(out, "chrome", "BUILD"), "utf8")).not.toBe(readFileSync(join(out, "firefox", "BUILD"), "utf8"));
  });

  // esbuild output is deterministic (same sources, same bytes), so this is an exact byte comparison.
  // A failure means an extension source (or daemon/src/pleed/web/tokens.css) changed without a
  // rebuild: run `node scripts/bundle.mjs` in extension/ and commit daemon/src/pleed/extension_dist/.
  it("the committed bundle is byte for byte a fresh build", () => {
    const committed = join(ROOT, "..", "daemon", "src", "pleed", "extension_dist");
    const fresh = filesUnder(out);
    expect(filesUnder(committed), "files in the committed bundle").toEqual(fresh);
    for (const file of fresh) {
      const same = readFileSync(join(committed, file)).equals(readFileSync(join(out, file)));
      expect(same, `${file} differs from a fresh build: rebuild with node scripts/bundle.mjs and commit it`).toBe(
        true,
      );
    }
  });

  it("replaces a previous bundle instead of merging into it", () => {
    writeFileSync(join(out, "stale.txt"), "left over");
    execFileSync("node", ["scripts/bundle.mjs", "--out", out], { cwd: ROOT, stdio: "pipe" });
    expect(readdirSync(out).sort()).toEqual(["VERSION", "chrome", "firefox"]);
  });
});
