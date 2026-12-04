// Screenshots for the docs, written to docs/img/. Drives headless Chrome over the DevTools protocol (no
// dependencies: Node's own WebSocket and fetch).
// - settings page: starts the demo daemon (scripts/demo_daemon.py: temp home, made-up sessions,
//   calendars and engines);
// - extension popup and onboarding page: builds extension/dist/chrome and opens its pages as files,
//   with `chrome.*` and the daemon stubbed in the page (made-up states and calls, see EXTENSION_SHOTS).
//
//   node scripts/screenshots.mjs [--out docs/img] [--chrome /path/to/chrome] [--only calendar] [--set settings|extension]
//
// Chrome: --chrome, else $CHROME, else the usual install paths. Fails on any console error of the page.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const OUT = resolve(repo, option("--out", "docs/img"));
const ONLY = option("--only", null);
const SET = option("--set", "all");
const DAEMON_PORT = 47899;
const DEBUG_PORT = 9339;

const CHROMES = [
  process.env.CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].filter(Boolean);

// name, section, theme, language, width, empty demo?
const SHOTS = [
  ["settings-light-en", "transcription", "light", "en", 1280],
  ["settings-dark-en", "transcription", "dark", "en", 1280],
  ["settings-light-ru", "transcription", "light", "ru", 1280],
  ["settings-dark-ru", "transcription", "dark", "ru", 1280],
  ["section-recording", "recording", "light", "en", 1280],
  ["section-outputs", "outputs", "light", "en", 1280],
  ["section-calendar", "calendar", "dark", "en", 1280],
  ["section-names", "names", "light", "en", 1280],
  ["section-hooks", "hooks", "light", "en", 1280],
  ["section-sessions", "sessions", "light", "en", 1280],
  ["section-sessions-ru", "sessions", "dark", "ru", 1280],
  ["section-about", "about", "dark", "en", 1280],
  ["mobile-calendar", "calendar", "light", "en", 360],
  ["mobile-sessions", "sessions", "dark", "ru", 360],
  ["mobile-transcription", "transcription", "dark", "en", 360],
];
const EMPTY_SHOTS = [["empty-sessions", "sessions", "light", "en", 1280], ["empty-calendar", "calendar", "dark", "ru", 1280]];

function startDaemon(extra = []) {
  const child = spawn("uv", ["run", "--project", "daemon", "python", "scripts/demo_daemon.py", "--port", String(DAEMON_PORT), ...extra], {
    cwd: repo,
    stdio: ["ignore", "pipe", "inherit"],
  });
  return new Promise((ok, fail) => {
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      if (line.startsWith("{")) ok({ child, ...JSON.parse(line) });
    });
    child.on("exit", (code) => fail(new Error(`demo daemon exited with ${code}`)));
  });
}

async function startChrome() {
  const chrome = option("--chrome", CHROMES.find((p) => existsSync(p)));
  if (!chrome) throw new Error("no Chrome found: pass --chrome or set CHROME");
  const profile = await mkdtemp(join(tmpdir(), "ct-shots-"));
  const child = spawn(chrome, ["--headless=new", `--remote-debugging-port=${DEBUG_PORT}`, `--user-data-dir=${profile}`, "--no-first-run", "--hide-scrollbars", "--force-color-profile=srgb", "about:blank"], { stdio: "ignore" });
  for (let i = 0; i < 100; i++) {
    try {
      const pages = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
      const page = pages.find((p) => p.type === "page");
      if (page) return { child, profile, ws: page.webSocketDebuggerUrl };
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("Chrome did not start");
}

function connect(url) {
  const socket = new WebSocket(url);
  let id = 0;
  const waiting = new Map();
  const errors = [];
  socket.addEventListener("message", (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && waiting.has(msg.id)) {
      const { ok, fail } = waiting.get(msg.id);
      waiting.delete(msg.id);
      msg.error ? fail(new Error(msg.error.message)) : ok(msg.result);
    } else if (msg.method === "Runtime.exceptionThrown") {
      errors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
    } else if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
      errors.push(msg.params.args.map((a) => a.value ?? a.description).join(" "));
    } else if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error") {
      errors.push(`${msg.params.entry.text} ${msg.params.entry.url || ""}`);
    }
  });
  const send = (method, params = {}) =>
    new Promise((ok, fail) => {
      waiting.set(++id, { ok, fail });
      socket.send(JSON.stringify({ id, method, params }));
    });
  return new Promise((ok) => socket.addEventListener("open", () => ok({ send, errors, close: () => socket.close() })));
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function shoot(cdp, baseUrl, [name, section, theme, lang, width]) {
  await cdp.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 2, mobile: width < 600 });
  await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }, { name: "prefers-reduced-motion", value: "reduce" }] });
  await cdp.send("Emulation.setLocaleOverride", { locale: lang === "ru" ? "ru-RU" : "en-US" }).catch(() => {});
  await cdp.send("Emulation.setUserAgentOverride", { userAgent: "Mozilla/5.0 (Macintosh) pleed-screenshots", acceptLanguage: lang === "ru" ? "ru-RU,ru" : "en-US,en", platform: "MacIntel" });
  await cdp.send("Page.navigate", { url: "about:blank" });
  await cdp.send("Page.navigate", { url: `${baseUrl}&section=${section}` });
  for (let i = 0; i < 50; i++) {
    const { result } = await cdp.send("Runtime.evaluate", { expression: `!!document.querySelector('#panel-${section}:not([hidden]) .panel-head') && document.getElementById('skeleton').hidden && !document.querySelector('.sk')`, returnByValue: true });
    if (result.value) break;
    await wait(100);
  }
  if (section === "transcription") {
    // Show a finished engine test (the demo tester answers at once).
    await cdp.send("Runtime.evaluate", { expression: `document.querySelector('.engine .btn-ghost')?.click()` });
    await wait(1800);
    await cdp.send("Runtime.evaluate", { expression: `document.querySelectorAll('.toast').forEach(t => t.remove())` });
  }
  if (section === "calendar") {
    await cdp.send("Runtime.evaluate", { expression: `document.querySelector('.cal .btn-ghost')?.click()` });
    await wait(800);
    await cdp.send("Runtime.evaluate", { expression: `document.querySelectorAll('.toast').forEach(t => t.remove())` });
  }
  await wait(300);
  if (width >= 1000) {
    // At desktop width no table may need sideways scrolling (hidden scrollbars would just cut it off).
    const { result } = await cdp.send("Runtime.evaluate", { expression: `[...document.querySelectorAll('.table-wrap')].some((e) => e.scrollWidth > e.clientWidth + 1)`, returnByValue: true });
    if (result.value) throw new Error(`${name}: a table is wider than its card`);
  }
  const metrics = await cdp.send("Page.getLayoutMetrics");
  const height = Math.ceil(Math.max(900, metrics.cssContentSize?.height ?? metrics.contentSize.height));
  await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: width < 600 });
  await wait(200);
  const { data } = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  await writeFile(join(OUT, `${name}.png`), Buffer.from(data, "base64"));
  console.log(`docs/img/${name}.png`);
}

async function run(shots, daemonArgs) {
  const daemon = await startDaemon(daemonArgs);
  const chrome = await startChrome();
  try {
    const cdp = await connect(chrome.ws);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Log.enable");
    for (const shot of shots) {
      if (ONLY && !shot[0].includes(ONLY)) continue;
      await shoot(cdp, daemon.url, shot);
    }
    cdp.close();
    const errors = cdp.errors.filter((e) => !/favicon/.test(e));
    if (errors.length) throw new Error(`console errors:\n${errors.join("\n")}`);
  } finally {
    chrome.child.kill();
    daemon.child.kill();
    await rm(chrome.profile, { recursive: true, force: true }).catch(() => {});
    await rm(daemon.home, { recursive: true, force: true }).catch(() => {});
  }
}

// ---- extension pages ----------------------------------------------------------------------------------

const MIN = 60_000;
const DEMO_SESSIONS = (now) => [
  { id: "s1", platform: "meet", meeting_code: "abc-defg-hij", title: "Weekly sync", state: "processing", created_at: now - 95 * MIN, ended_at: now - 52 * MIN },
  { id: "s2", platform: "meet", meeting_code: "kpq-rstu-vwx", title: "Design review", state: "done", created_at: now - 4 * 60 * MIN, ended_at: now - 3.4 * 60 * MIN },
  { id: "s3", platform: "meet", meeting_code: "mno-pqrs-tuv", title: "Customer interview", state: "done", created_at: now - 26 * 60 * MIN, ended_at: now - 25.3 * 60 * MIN },
  { id: "s4", platform: "meet", meeting_code: "fgh-ijkl-mno", title: "", state: "failed", created_at: now - 29 * 60 * MIN, ended_at: now - 28.8 * 60 * MIN },
  { id: "s5", platform: "meet", meeting_code: "zzz-yyyy-xxx", title: "Planning", state: "done", lost_audio: true, created_at: now - 50 * 60 * MIN, ended_at: now - 49 * 60 * MIN },
];
const DEMO_SESSIONS_RU = (now) => DEMO_SESSIONS(now).map((s, i) => ({ ...s, title: ["Еженедельная встреча", "Ревью дизайна", "Интервью с клиентом", "", "Планирование"][i] }));

// name, page, theme, scenario: lang, up (daemon answers), paired, page (the tab's call), recording (background)
const EXTENSION_SHOTS = [
  ["popup-offline", "popup", "light", { lang: "en", up: false, paired: true }],
  ["popup-pair", "popup", "light", { lang: "en", up: true, paired: false, typed: "482" }],
  ["popup-ready", "popup", "light", { lang: "en", up: true, paired: true, page: { platform: "meet", state: "idle" } }],
  ["popup-recording", "popup", "light", { lang: "en", up: true, paired: true, page: { platform: "meet", state: "recording", title: "Design review", elapsed: 754_000 } }],
  ["popup-consent", "popup", "light", { lang: "en", up: true, paired: true, page: { platform: "meet", state: "consent" } }],
  ["popup-recording-dark", "popup", "dark", { lang: "en", up: true, paired: true, page: { platform: "meet", state: "recording", title: "Design review", elapsed: 754_000 } }],
  ["popup-ready-dark-ru", "popup", "dark", { lang: "ru", up: true, paired: true, page: null }],
  ["popup-offline-dark-ru", "popup", "dark", { lang: "ru", up: false, paired: true }],
  ["onboarding-light-en", "onboarding", "light", { lang: "en", up: false, paired: false }],
  ["onboarding-dark-en", "onboarding", "dark", { lang: "en", up: false, paired: false }],
  ["onboarding-light-ru", "onboarding", "light", { lang: "ru", up: false, paired: false }],
  ["onboarding-dark-ru", "onboarding", "dark", { lang: "ru", up: false, paired: false }],
  ["onboarding-pair-light-en", "onboarding", "light", { lang: "en", up: true, paired: false }],
  ["onboarding-done-light-en", "onboarding", "light", { lang: "en", up: true, paired: true, recording: true }],
  ["onboarding-done-dark-ru", "onboarding", "dark", { lang: "ru", up: true, paired: true, recording: true }],
];

// The real versions, so the docs never show one that does not exist.
const EXTENSION_VERSION = JSON.parse(readFileSync(join(repo, "extension", "package.json"), "utf8")).version;
const DAEMON_VERSION = readFileSync(join(repo, "daemon", "src", "pleed", "__init__.py"), "utf8").match(/__version__\s*=\s*"([^"]+)"/)[1];

/** Runs in the page before its scripts: `chrome.*` of an extension page and a daemon behind fetch. */
function extensionStub(scenario) {
  const S = scenario;
  const now = Date.now();
  const store = S.paired ? { token: "demo-token" } : {};
  const page = S.page ? { ...S.page, startedAt: S.page.elapsed ? now - S.page.elapsed : undefined } : undefined;
  const json = (status, data) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
  window.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const route = `${init.method || "GET"} ${url.pathname}`;
    if (!S.up) throw new TypeError("Failed to fetch");
    const authorized = Boolean(store.token) && (init.headers || {}).Authorization === `Bearer ${store.token}`;
    if (route === "GET /v1/health") return json(200, { ok: true, version: S.daemonVersion, protocol: 1 });
    if (route === "POST /v1/pair") return json(200, { token: "demo-token" });
    if (!authorized) return json(401, { error: "unauthorized" });
    if (route === "GET /v1/extension-config") return json(200, { protocol: 1, platforms: { meet: { enabled: true, start: "ask" } }, exclude: [] });
    if (route === "GET /v1/sessions") return json(200, S.sessions);
    if (route === "POST /v1/ui-token") return json(200, { token: "ui" });
    return json(404, { error: "not_found" });
  };
  const status = { daemon: { kind: S.up ? "ok" : "unreachable" }, paired: S.paired, lostAudio: false, recording: Boolean(S.recording), pendingBytes: 0, pendingItems: 0, droppedItems: 0, unknownSessionItems: 0 };
  Object.defineProperty(window, "chrome", {
    configurable: true,
    value: {
      runtime: {
        id: "demo",
        sendMessage: async (m) => (m.kind === "get_status" ? status : { ok: true }),
        getURL: (path) => path,
        getManifest: () => ({ version: S.extensionVersion }),
        getPlatformInfo: async () => ({ os: "mac", arch: "arm" }),
      },
      tabs: { query: async () => [{ id: 1 }], sendMessage: async (_id, m) => (m.kind === "page_status" ? page : { ok: true }), create: async () => ({}) },
      storage: {
        local: {
          get: async (keys) => Object.fromEntries(keys.filter((k) => k in store).map((k) => [k, store[k]])),
          set: async (items) => void Object.assign(store, items),
          remove: async (keys) => keys.forEach((k) => delete store[k]),
        },
      },
      i18n: { getUILanguage: () => S.lang },
    },
  });
}

async function shootExtension(cdp, dist, [name, page, theme, scenario]) {
  const width = page === "popup" ? 360 : 1100;
  const now = Date.now();
  const full = { ...scenario, extensionVersion: EXTENSION_VERSION, daemonVersion: DAEMON_VERSION, sessions: (scenario.lang === "ru" ? DEMO_SESSIONS_RU : DEMO_SESSIONS)(now) };
  // A short viewport: the popup sizes to its content, like the real one.
  await cdp.send("Emulation.setDeviceMetricsOverride", { width, height: page === "popup" ? 200 : 900, deviceScaleFactor: 2, mobile: false });
  await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: theme }, { name: "prefers-reduced-motion", value: "reduce" }] });
  const { identifier } = await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `(${extensionStub})(${JSON.stringify(full)});` });
  await cdp.send("Page.navigate", { url: "about:blank" });
  await cdp.send("Page.navigate", { url: `file://${join(dist, `${page}.html`)}` });
  const ready = page === "popup" ? `!!document.querySelector('.hero')` : `!!document.querySelector('[data-step="daemon"][data-state]:not([data-state="checking"])')`;
  for (let i = 0; i < 50; i++) {
    const { result } = await cdp.send("Runtime.evaluate", { expression: ready, returnByValue: true });
    if (result.value) break;
    await wait(100);
  }
  await wait(400);
  if (scenario.typed) {
    // A half-typed code, focus on the next box.
    await cdp.send("Runtime.evaluate", {
      expression: `(() => { const boxes = [...document.querySelectorAll('.code-field input')]; ${JSON.stringify(scenario.typed)}.split('').forEach((d, i) => { boxes[i].value = d; }); boxes[${scenario.typed.length}].focus(); })()`,
    });
    await wait(100);
  }
  await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
  const metrics = await cdp.send("Page.getLayoutMetrics");
  const height = Math.ceil(metrics.cssContentSize?.height ?? metrics.contentSize.height);
  await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: false });
  await wait(200);
  const { data } = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  await writeFile(join(OUT, `${name}.png`), Buffer.from(data, "base64"));
  console.log(`docs/img/${name}.png`);
}

async function runExtension() {
  execFileSync(process.execPath, ["build.mjs", "--target", "chrome"], { cwd: join(repo, "extension"), stdio: "inherit" });
  const dist = join(repo, "extension", "dist", "chrome");
  const chrome = await startChrome();
  try {
    const cdp = await connect(chrome.ws);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Log.enable");
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }); // show the focused code box
    for (const shot of EXTENSION_SHOTS) {
      if (ONLY && !shot[0].includes(ONLY)) continue;
      await shootExtension(cdp, dist, shot);
    }
    cdp.close();
    const errors = cdp.errors.filter((e) => !/favicon/.test(e));
    if (errors.length) throw new Error(`console errors:\n${errors.join("\n")}`);
  } finally {
    chrome.child.kill();
    await rm(chrome.profile, { recursive: true, force: true }).catch(() => {});
  }
}

await mkdir(OUT, { recursive: true });
if (SET === "all" || SET === "settings") {
  await run(SHOTS, []);
  await run(EMPTY_SHOTS, ["--empty"]);
}
if (SET === "all" || SET === "extension") await runExtension();
