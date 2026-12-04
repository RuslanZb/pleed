/**
 * What the Meet page shows: participant tiles (`[data-participant-id]` = the deviceId, the name
 * in `span.notranslate`) as the name fallback when Meet's messages carry none, the meeting title
 * and the meeting code.
 */

import { DEVICE_RE } from "./collections";

const MAX_NAME = 80;
const CODE_RE = /^\/([a-z]{3,4}-[a-z]{4}-[a-z]{3,4})(?:\/|$)/;

export interface DomTile {
  device: string;
  name?: string;
  self: boolean;
}

/** The minimal element API the scan uses (a real Element in the page). */
interface TileElement {
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  querySelector(selectors: string): { textContent: string | null } | null;
}
export interface TileRoot {
  querySelectorAll(selectors: string): ArrayLike<unknown> | Iterable<unknown>;
}

/** One entry per device (the same participant may have several tiles). */
export function scanTiles(root: TileRoot): DomTile[] {
  const tiles: DomTile[] = [];
  const seen = new Set<string>();
  for (const node of Array.from(root.querySelectorAll("[data-participant-id]") as ArrayLike<unknown>)) {
    const el = node as TileElement;
    const device = el.getAttribute("data-participant-id");
    // Only device ids join with the sources Meet's messages map; other ids name nobody.
    if (!device || seen.has(device) || !DEVICE_RE.test(device)) continue;
    seen.add(device);
    const name = (el.querySelector("span.notranslate")?.textContent ?? "").trim().slice(0, MAX_NAME);
    const self = el.hasAttribute("data-self-name") || el.querySelector("[data-self-name]") !== null;
    tiles.push({ device, ...(name ? { name } : {}), self });
  }
  return tiles;
}

/** The minimal element API the control scan uses. */
interface ControlElement {
  getAttribute(name: string): string | null;
  textContent: string | null;
}

export type CallScreen = "in_call" | "ended" | "other";

// Labels in English and Russian (the UI languages the project supports). Meet's call controls are
// stable, labelled buttons; class names are obfuscated and change, so only labels are used.
const LEAVE_RE = /leave call|leave meeting|покинуть видеовстречу|покинуть встречу|покинуть звонок|выйти из (?:звонка|встречи)/i;
const POST_CALL_RE =
  /\brejoin\b|return to home screen|подключиться снова|присоединиться снова|подключиться повторно|вернуться на главный экран/i;
/** A control's own text counts as its label only when short: a container's text is not a button. */
const MAX_TEXT_LABEL = 40;

/** What the page shows: the call controls (the leave button), the post-call screen (rejoin / return
 *  home buttons, no leave button), or anything else (lobby, landing page, a page mid re-render). */
export function callScreen(root: TileRoot): CallScreen {
  let post = false;
  for (const node of Array.from(root.querySelectorAll('button, [role="button"]') as ArrayLike<unknown>)) {
    const el = node as ControlElement;
    const text = (el.textContent ?? "").trim();
    const label = (el.getAttribute("aria-label") || el.getAttribute("data-tooltip") || (text.length <= MAX_TEXT_LABEL ? text : "")).trim();
    if (!label) continue;
    if (LEAVE_RE.test(label)) return "in_call";
    if (POST_CALL_RE.test(label)) post = true;
  }
  return post ? "ended" : "other";
}

/** The meeting's name from `document.title`: without Meet's decoration ("Meet – x", "x - Google
 *  Meet"); empty when the title is only the meeting code or Meet itself. */
export function cleanTitle(title: string, code: string): string {
  const text = title
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^Meet\s*[-–—]\s*/, "")
    .replace(/\s*[-–—]\s*Google Meet$/, "")
    .trim();
  if (/^(Google )?Meet$/.test(text)) return "";
  if (code && text.toLowerCase() === code.toLowerCase()) return "";
  return text;
}

/** The `abc-defg-hij` code from the page path, or "" (lobby, landing page). */
export const meetingCode = (pathname: string) => CODE_RE.exec(pathname)?.[1] ?? "";
