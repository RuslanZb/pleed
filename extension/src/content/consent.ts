/**
 * The consent banner: «Record this <platform> call? Yes / No», with «always record calls in
 * <platform>», in the top right corner of the call page. Built to be noticed (the owner missed the
 * first, small one twice): a large card with the pleed mark, an accent border, a short
 * entrance and a few seconds of attention pulse (none of it under `prefers-reduced-motion`).
 *
 * - A closed shadow root: the page's own scripts cannot reach the buttons, so they cannot answer
 *   for the user.
 * - Top right, never at the bottom: Meet's control bar must stay clear.
 * - No external resources and no <style> element or style attribute (the call page's CSP may
 *   forbid them): styles are set through the CSSOM, the mark is built from SVG DOM nodes and the
 *   motion is `element.animate()` (not CSP-bound).
 * - A polite dialog (not an alertdialog: nothing moves focus into it). Keyboard: real buttons and
 *   a real checkbox with its label (Tab, Enter, Space) and Escape = «No» while focus is inside. It
 *   never grabs focus by itself: a stray Enter in the call chat must not count as consent.
 * - «Always» counts only together with «Yes»: «No» and Escape answer `always: false` whatever the
 *   box says.
 */

import { pickLang, type Lang } from "../shared/lang";

export type BannerDecision = "yes" | "no";

export interface BannerResult {
  decision: BannerDecision;
  /** The «always record» box was ticked and the answer is «yes». */
  always: boolean;
}

export interface BannerOptions {
  doc: Document;
  /** `navigator.language` of the page. */
  language: string;
  /** The session's platform id (`meet`, `zoom`...): named in the question. */
  platform: string;
  onDecision(result: BannerResult): void;
}

export interface Banner {
  host: HTMLElement;
  /** The closed shadow root, exposed to the creator only. */
  root: ShadowRoot;
  close(): void;
}

const ACCENT = "#4f46e5";
const SVG_NS = "http://www.w3.org/2000/svg";

/** Display names (the popup's, kept here because content scripts do not import popup code). */
const PLATFORM_NAMES: Record<Lang, Record<string, string>> = {
  en: { meet: "Google Meet", zoom: "Zoom", discord: "Discord", telemost: "Telemost" },
  ru: { meet: "Google Meet", zoom: "Zoom", discord: "Discord", telemost: "Телемост" },
};

export function bannerPlatformName(platform: string, lang: Lang): string {
  return PLATFORM_NAMES[lang][platform] ?? platform;
}

/** The name after the Russian «в» (locative): «в Телемосте». The other names do not decline. */
const RU_LOCATIVE: Record<string, string> = { telemost: "Телемосте" };

function platformAfterPreposition(platform: string, lang: Lang): string {
  return lang === "ru" ? (RU_LOCATIVE[platform] ?? bannerPlatformName(platform, lang)) : bannerPlatformName(platform, lang);
}

const TEXT: Record<
  Lang,
  { question(platform: string): string; always(platform: string): string; hint: string; yes: string; no: string }
> = {
  en: {
    question: (platform) => `Record this ${platform} call?`,
    always: (platform) => `Always record calls in ${platform}`,
    hint: "You can change this in the extension settings",
    yes: "Yes",
    no: "No",
  },
  ru: {
    question: (platform) => `Записать этот звонок в ${platform}?`,
    always: (platform) => `Всегда записывать звонки в ${platform}`,
    hint: "Это можно поменять в настройках расширения",
    yes: "Да",
    no: "Нет",
  },
};

function styled<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  css: Partial<CSSStyleDeclaration>,
): HTMLElementTagNameMap[K] {
  const element = doc.createElement(tag);
  Object.assign(element.style, css);
  return element;
}

/** The pleed mark (`web/favicon.svg`): an accent rounded square with four white bars. */
function logoMark(doc: Document): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, "svg");
  const set = (element: Element, attributes: Record<string, string>) => {
    for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  };
  set(svg, { viewBox: "0 0 24 24", width: "32", height: "32", fill: "none", "stroke-linecap": "round", "aria-hidden": "true" });
  svg.style.flex = "none";
  const square = doc.createElementNS(SVG_NS, "rect");
  set(square, { x: "1", y: "1", width: "22", height: "22", rx: "6", fill: ACCENT });
  const bars = doc.createElementNS(SVG_NS, "g");
  set(bars, { stroke: "#ffffff", "stroke-width": "2.2" });
  for (const [x, y1, y2] of [["7", "10", "14"], ["10.33", "6.5", "17.5"], ["13.67", "8.5", "15.5"], ["17", "11", "13"]] as const) {
    const bar = doc.createElementNS(SVG_NS, "line");
    set(bar, { x1: x, y1, x2: x, y2 });
    bars.append(bar);
  }
  svg.append(square, bars);
  return svg;
}

const RESTING_SHADOW = "0 8px 28px rgba(0,0,0,0.45)";

/** A short slide-in, then a pulse of the border glow for about three seconds. Skipped when the
 *  user prefers reduced motion or the page has no Web Animations. */
function animateIn(doc: Document, box: HTMLElement): void {
  const view = doc.defaultView;
  if (view?.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  if (typeof box.animate !== "function") return;
  box.animate(
    [
      { opacity: 0, transform: "translateY(-14px)" },
      { opacity: 1, transform: "translateY(0)" },
    ],
    { duration: 200, easing: "ease-out" },
  );
  box.animate(
    [
      { boxShadow: `${RESTING_SHADOW}, 0 0 0 0 rgba(79,70,229,0.7)` },
      { boxShadow: `${RESTING_SHADOW}, 0 0 0 14px rgba(79,70,229,0)` },
    ],
    { duration: 1000, iterations: 3, delay: 200, easing: "ease-out" },
  );
}

export function showConsentBanner(options: BannerOptions): Banner {
  const { doc } = options;
  const lang = pickLang(options.language);
  const text = TEXT[lang];
  const platform = bannerPlatformName(options.platform, lang);
  const inPlatform = platformAfterPreposition(options.platform, lang);
  const question = text.question(inPlatform);

  const host = styled(doc, "div", {
    position: "fixed",
    top: "16px",
    right: "16px",
    zIndex: "2147483647",
  });
  try {
    return build(options, host, text, platform, inPlatform, question);
  } catch (error) {
    host.remove(); // a banner that failed to build must not stay on the page
    throw error;
  }
}

function build(
  options: BannerOptions,
  host: HTMLElement,
  text: (typeof TEXT)[Lang],
  platform: string,
  inPlatform: string,
  question: string,
): Banner {
  const { doc } = options;
  const root = host.attachShadow({ mode: "closed" });

  const box = styled(doc, "div", {
    boxSizing: "border-box",
    width: "360px",
    maxWidth: "calc(100vw - 32px)",
    display: "flex",
    flexDirection: "column",
    gap: "14px",
    padding: "16px",
    background: "#202124",
    color: "#ffffff",
    font: "15px/1.35 system-ui, sans-serif",
    border: `2px solid ${ACCENT}`,
    borderRadius: "12px",
    boxShadow: RESTING_SHADOW,
  });
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-label", question);

  const heading = styled(doc, "div", { display: "flex", alignItems: "center", gap: "12px" });
  const title = styled(doc, "div", { display: "flex", flexDirection: "column", minWidth: "0" });
  const label = styled(doc, "span", { fontWeight: "600", fontSize: "15px" });
  label.setAttribute("aria-live", "polite");
  label.textContent = question;
  const source = styled(doc, "span", { fontSize: "12px", color: "#b4b8c0" });
  source.textContent = `pleed \u00b7 ${platform}`;
  title.append(label, source);
  heading.append(logoMark(doc), title);

  let decided = false;
  const decide = (decision: BannerDecision) => {
    if (decided) return;
    decided = true;
    const always = decision === "yes" && alwaysBox.checked;
    close();
    options.onDecision({ decision, always });
  };

  const alwaysBox = styled(doc, "input", { margin: "0", width: "16px", height: "16px", accentColor: ACCENT, cursor: "pointer", flex: "none" });
  alwaysBox.type = "checkbox";
  alwaysBox.checked = false;
  const alwaysRow = styled(doc, "label", { display: "flex", alignItems: "center", gap: "8px", fontSize: "14px", cursor: "pointer" });
  const alwaysText = doc.createElement("span");
  alwaysText.textContent = text.always(inPlatform);
  alwaysRow.append(alwaysBox, alwaysText);
  const hint = styled(doc, "div", { fontSize: "12px", color: "#b4b8c0", marginTop: "-8px", paddingLeft: "24px" });
  hint.textContent = text.hint;
  hint.hidden = true;
  alwaysBox.addEventListener("change", () => {
    hint.hidden = !alwaysBox.checked;
  });

  const button = (caption: string, decision: BannerDecision, primary: boolean) => {
    const element = styled(doc, "button", {
      padding: "8px 20px",
      border: primary ? `1px solid ${ACCENT}` : "1px solid #9aa0a6",
      borderRadius: "8px",
      background: primary ? ACCENT : "transparent",
      color: "#ffffff",
      font: "inherit",
      fontWeight: primary ? "600" : "400",
      cursor: "pointer",
    });
    element.type = "button";
    element.textContent = caption;
    element.addEventListener("click", () => decide(decision));
    return element;
  };
  const buttons = styled(doc, "div", { display: "flex", gap: "10px" });
  buttons.append(button(text.yes, "yes", true), button(text.no, "no", false));

  const controls = styled(doc, "div", { display: "flex", flexDirection: "column", gap: "12px" });
  controls.append(alwaysRow, hint, buttons);

  box.append(heading, controls);
  root.addEventListener("keydown", (event) => {
    if ((event as KeyboardEvent).key === "Escape") decide("no");
  });
  root.append(box);
  (doc.body ?? doc.documentElement).append(host);
  try {
    animateIn(doc, box);
  } catch {
    // Decorative: a browser that rejects the keyframes must not cost the user the question.
  }

  function close(): void {
    host.remove();
  }
  return { host, root, close };
}
