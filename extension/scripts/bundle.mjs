// Builds both targets and copies them into the daemon package, so `uv build` ships the extension.
//   node extension/scripts/bundle.mjs [--out <dir>]
// Default output: daemon/src/pleed/extension_dist/{chrome,firefox}/ plus a VERSION file
// (the extension version). The folder is committed, because `uv tool install … @ git+…` builds the
// daemon without running Node: rebuild and commit it with every extension change.
// tests/bundle.test.ts fails when the committed copy differs from a fresh build.
import { execFileSync } from "node:child_process";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const extensionRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_OUT = resolve(extensionRoot, "..", "daemon", "src", "pleed", "extension_dist");
export const TARGETS = ["chrome", "firefox"];

/** Build every target, then replace `out` with copies of their dist folders and a VERSION file. */
export async function bundle(out = DEFAULT_OUT) {
  for (const target of TARGETS) {
    execFileSync(process.execPath, ["build.mjs", "--target", target], { cwd: extensionRoot, stdio: "inherit" });
  }
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  for (const target of TARGETS) {
    await cp(join(extensionRoot, "dist", target), join(out, target), { recursive: true });
  }
  const { version } = JSON.parse(await readFile(join(extensionRoot, "package.json"), "utf8"));
  await writeFile(join(out, "VERSION"), `${version}\n`);
  return out;
}

async function main() {
  const argv = process.argv.slice(2);
  const at = argv.indexOf("--out");
  const out = at === -1 ? DEFAULT_OUT : resolve(argv[at + 1] ?? "");
  if (at !== -1 && !argv[at + 1]) {
    console.error("usage: node extension/scripts/bundle.mjs [--out <dir>]");
    process.exit(2);
  }
  await bundle(out);
  console.log(`bundled the extension into ${out}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
