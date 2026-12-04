// Pure helpers of the settings page (no DOM): alias rows, URL masking, schema lookups, the engine
// chain, unsaved-change tracking, output destinations, file name preview, formatters.
// Kept apart from app.js so they can be tested with node.

// The daemon matches aliases ignoring case and runs of whitespace (outputs.base.display_names).
export function normalizeName(name) {
  return String(name).split(/\s+/).filter(Boolean).join(" ").toLowerCase();
}

// {"Ann": "Anna K"} -> [{from: "Ann", to: "Anna K"}]. The page edits rows, never the object:
// a half-typed name must not overwrite another alias.
export function aliasRowsFrom(aliases) {
  return Object.entries(aliases || {}).map(([from, to]) => ({ from, to }));
}

// Problems that block saving: [{index, kind: "empty_from" | "empty_to" | "duplicate", name, of?}].
export function aliasProblems(rows) {
  const problems = [];
  const firstSeen = new Map();
  rows.forEach((row, index) => {
    const key = normalizeName(row.from);
    if (!key) {
      problems.push({ index, kind: "empty_from", name: row.from });
      return;
    }
    if (!String(row.to).trim()) problems.push({ index, kind: "empty_to", name: row.from });
    if (firstSeen.has(key)) problems.push({ index, kind: "duplicate", name: row.from, of: firstSeen.get(key) });
    else firstSeen.set(key, index);
  });
  return problems;
}

// Rows -> the object the daemon stores. Refuses rows with problems: nothing is dropped silently.
export function aliasesFromRows(rows) {
  if (aliasProblems(rows).length) throw new Error("alias rows have problems");
  const aliases = {};
  for (const row of rows) aliases[row.from.trim()] = row.to.trim();
  return aliases;
}

// "https://user:pw@hooks.example.com/services/T0/B0/secret?x=1" -> "https://hooks.example.com/...".
// Scheme and host only; anything that is not a URL is not shown at all (it may be a secret).
export function maskUrl(value) {
  if (!value) return null;
  try {
    const url = new URL(String(value));
    return url.host ? `${url.protocol}//${url.host}/...` : null;
  } catch {
    return null;
  }
}

export function schemaProperty(schema, definition, property) {
  const node = schema && schema.$defs && schema.$defs[definition];
  return (node && node.properties && node.properties[property]) || {};
}

// Allowed values of a field (pydantic puts them in "enum"); [] when the schema has none.
export function enumFromSchema(schema, definition, property) {
  const { enum: values } = schemaProperty(schema, definition, property);
  return Array.isArray(values) ? [...values] : [];
}

export function defaultFromSchema(schema, definition, property) {
  return schemaProperty(schema, definition, property).default;
}

// A select's choices: the allowed values, plus the current one when it is not among them.
export function choicesWith(values, current) {
  return current === undefined || values.includes(current) ? [...values] : [...values, current];
}

// ---- engine chain ----------------------------------------------------------------------------
// The chain is a list of engine names in the order they are tried; a name appears at most once.
// Every helper returns a new array: the page re-renders from state, never edits a list in place.

export function uniqueChain(names) {
  return [...new Set((names || []).filter((n) => typeof n === "string" && n))];
}

// Move the item at `from` to position `to` (both clamped to the list).
export function moveItem(list, from, to) {
  const items = [...list];
  if (items.length === 0) return items;
  const last = items.length - 1;
  const clamp = (i) => Math.min(Math.max(i, 0), last);
  const [item] = items.splice(clamp(from), 1);
  items.splice(clamp(to), 0, item);
  return items;
}

export function addUnique(list, name) {
  return list.includes(name) ? [...list] : [...list, name];
}

// Names that can still be added: "auto" first, then every engine the daemon lists, minus the chain.
export function chainCandidates(chain, engineNames) {
  return uniqueChain(["auto", ...engineNames]).filter((n) => !chain.includes(n));
}

// ---- unsaved changes ---------------------------------------------------------------------------

// JSON with object keys sorted, so key order never reads as a change.
export function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

export function isDirty(baseline, draft) {
  return stableStringify(baseline) !== stableStringify(draft);
}

// Whether one engine's options (model, ...) differ from what is saved: an engine test runs with the
// saved settings, so the page asks to save first.
export function engineOptionsDirty(baseline, draft, engine) {
  const pick = (settings) => ((settings && settings.transcription && settings.transcription.options) || {})[engine] || {};
  return isDirty(pick(baseline), pick(draft));
}

// ---- engine models and spoken language ----------------------------------------------------------------

export const OTHER = "__other__";

// The model select of an engine: "" is the engine's default, a catalog value, or OTHER (free text).
// `info` is the catalog entry the selection downloads (null for a custom model or no catalog).
export function modelChoice(row, current) {
  const models = (row && row.models) || [];
  const value = current || "";
  const known = value === "" || models.some((m) => m.value === value);
  const defaultModel = (row && row.default_model) || "";
  const defaultEntry = models.find((m) => m.value === defaultModel) || null;
  const info = value === "" ? defaultEntry : models.find((m) => m.value === value) || null;
  return { models, defaultLabel: defaultEntry ? defaultEntry.label : defaultModel, selected: known ? value : OTHER, other: !known, info };
}

// Download size the way the setup wizard words it: "486 MB", "1.6 GB" (decimal comma in Russian).
export function formatSize(mb, lang) {
  if (mb < 1000) return lang === "ru" ? `${mb} МБ` : `${mb} MB`;
  const number = (mb / 1000).toFixed(1);
  return lang === "ru" ? `${number.replace(".", ",")} ГБ` : `${number} GB`;
}

// Offered in the spoken-language select (any other ISO code goes through "Other code…").
export const SPOKEN_LANGUAGES = ["en", "ru", "uk", "de", "es", "fr", "pt", "it", "tr", "zh", "ja", "ko"];

export function languageName(code, lang) {
  try {
    const name = new Intl.DisplayNames([lang], { type: "language", fallback: "none" }).of(code);
    return name ? name.charAt(0).toLocaleUpperCase(lang) + name.slice(1) : code;
  } catch {
    return code;
  }
}

export function languageChoice(value) {
  const code = value || "auto";
  const known = code === "auto" || SPOKEN_LANGUAGES.includes(code);
  return { selected: known ? code : OTHER, other: !known };
}

// ---- outputs: destinations ------------------------------------------------------------------------
// The daemon stores one entry per format ({type, dir, filename, template?, ...}). The page shows
// destinations instead: a folder + file name with a checklist of formats. Each format keeps its own
// original entry, so keys the page does not know survive a save.

// A format appears at most once per destination: a second entry of the same type with the same folder
// and name (possible in hand-written TOML, e.g. two templates) gets a card of its own, so toggling a
// format can never merge or drop one.
export function groupOutputs(outputs) {
  const groups = [];
  for (const entry of outputs || []) {
    let group = groups.find((g) => g.dir === entry.dir && g.filename === entry.filename && !g.entries.some((e) => e.type === entry.type));
    if (!group) {
      group = { dir: entry.dir, filename: entry.filename, entries: [] };
      groups.push(group);
    }
    group.entries.push(structuredClone(entry));
  }
  return groups;
}

export function groupTypes(group) {
  return group.entries.map((e) => e.type);
}

// A new group with `type` checked or unchecked (a new format starts with the group's folder and name).
export function toggleType(group, type, on) {
  const entries = group.entries.filter((e) => e.type !== type);
  if (on) {
    const old = group.entries.find((e) => e.type === type);
    entries.push(old ? old : { type, dir: group.dir, filename: group.filename });
  }
  return { ...group, entries };
}

export function outputsFromGroups(groups) {
  return groups.flatMap((g) => g.entries.map((e) => ({ ...e, dir: g.dir, filename: g.filename })));
}

// ---- file names (mirrors pleed.outputs.naming for the preview) -----------------------------------

const EXTENSIONS = { markdown: "md" };
const MAX_NAME_CHARS = 120;
// Control characters and the characters file systems refuse.
const UNSAFE = /[\u0000-\u001f\u007f-\u009f<>:"/\\|?*]/g;

export function extensionFor(type) {
  return EXTENSIONS[type] || type;
}

function cleanPart(text) {
  return String(text).replace(UNSAFE, " ").normalize("NFC").split(/\s+/).filter(Boolean).join(" ").replace(/^[ .]+|[ .]+$/g, "");
}

// -> {name} or {error: "unknown", placeholder}. `sample` maps placeholder -> value.
export function previewFilename(template, sample, placeholders, ext) {
  const known = new Set(placeholders || []);
  let unknown = null;
  const expanded = String(template).replace(/\{(\w+)\}/g, (match, key) => {
    if (!known.has(key)) {
      unknown = unknown ?? key;
      return "";
    }
    return cleanPart(sample[key] ?? "");
  });
  if (unknown !== null) return { error: "unknown", placeholder: unknown };
  const stem = cleanPart(expanded) || "transcript";
  const suffix = `.${ext}`;
  return { name: stem.slice(0, MAX_NAME_CHARS - suffix.length).replace(/[ .]+$/, "") + suffix };
}

// The daemon refuses a relative output folder (it would depend on its working directory).
export function dirProblem(dir) {
  const value = String(dir ?? "").trim();
  if (!value) return "empty";
  if (value.startsWith("~") || value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\")) {
    return null;
  }
  return "relative";
}

// ---- small formatters ------------------------------------------------------------------------------

export function formatDuration(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "";
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

// Attribution coverage (share of speech time with a resolved name) as a colour level.
export function coverageLevel(coverage) {
  if (typeof coverage !== "number") return "none";
  if (coverage >= 0.9) return "good";
  if (coverage >= 0.6) return "fair";
  return "poor";
}

// Theme preference ("system" | "light" | "dark") -> the theme to show.
export function resolveTheme(preference, systemDark) {
  if (preference === "light" || preference === "dark") return preference;
  return systemDark ? "dark" : "light";
}

// ---- access ----------------------------------------------------------------------------------------

export const TOKEN_KEY = "pleed.token";

// What the page can do right now: "no_token" (opened without one), "expired" (the daemon refused it),
// "down" (the daemon does not answer), "loading", or "ok".
export function accessState({ token, status, statusDown, expired }) {
  if (!token) return expired ? "expired" : "no_token";
  if (statusDown) return "down";
  return status ? "ok" : "loading";
}

// `pleed settings` and the extension open /ui/#token=...[&section=...].
export function tokenFromFragment(hash) {
  const fragment = new URLSearchParams(String(hash || "").replace(/^#/, ""));
  const token = fragment.get("token");
  return { token: token || null, section: token ? fragment.get("section") || null : null };
}

// The daemon refused `used`: forget it, unless another tab has stored a fresh one in the meantime.
export function forgetToken(storage, used) {
  try {
    if (storage.getItem(TOKEN_KEY) === used) storage.removeItem(TOKEN_KEY);
  } catch {
    // storage blocked (or none): nothing was kept
  }
}

// After the daemon refused `used`: the token another tab stored meanwhile, or null when there is none
// (then access has really expired). `used` itself is forgotten.
export function tokenAfterRefusal(storage, used) {
  forgetToken(storage, used);
  try {
    const stored = storage.getItem(TOKEN_KEY);
    return stored && stored !== used ? stored : null;
  } catch {
    return null;
  }
}

// The settings revision in an `ETag` header (`"abc123"`, maybe weak `W/"…"`); null without one.
export function revisionFromEtag(etag) {
  if (typeof etag !== "string" || !etag.trim()) return null;
  return etag.trim().replace(/^W\//, "").replace(/^"|"$/g, "") || null;
}

// The calendars of a settings body, minus those the daemon no longer has (removed in another tab or
// by the CLI since the page loaded): an edit of one of those has nowhere to go.
export function keepKnownCalendars(calendars, knownIds) {
  const known = new Set(knownIds);
  return (calendars || []).filter((c) => known.has(c.id));
}
