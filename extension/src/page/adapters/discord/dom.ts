// Discord participant names and the channel title, read from the page DOM (read-only: nothing is mutated or injected).
// Why the DOM: the voice gateway carries no names, the main gateway is compressed and possibly ETF, and hooking webpack/React
// state is fragile across builds. The DOM shows what the user sees (the server nickname) and keys by the user id inside avatar URLs.
// Known limit: a default avatar (`/embed/avatars/N.png`) has no user id in the DOM, so that user stays `Speaker N`.

/** cdn.discordapp.com/avatars/<id>/…, /guilds/<g>/users/<id>/avatars/… */
export const AVATAR_ID = /\/(?:avatars|users)\/(\d{17,20})\//;
// unverified (desk research); pin at the first live run
export const NAME_SELECTOR = '[class*="username"], [class*="name_"]';

export interface DomName {
  userId: string;
  name: string;
}

const AVATAR_CANDIDATES = 'img[src], [style*="avatars"]';
const DEFAULT_AVATAR = /\/embed\/avatars\//;
const MAX_ANCESTORS = 4;
const MAX_TEXT = 100;

const clean = (text: string | null): string => (text ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_TEXT).trim();

/** The image URL an avatar element shows: `src` of an `<img>`, else the first `url(...)` of an inline style. */
function avatarUrlOf(el: Element): string {
  const src = el.getAttribute("src");
  if (src !== null && el.tagName === "IMG") return src;
  return /url\(\s*(?:&quot;|["']?)([^"')]+)/.exec(el.getAttribute("style") ?? "")?.[1] ?? "";
}

const isAvatar = (el: Element): boolean => {
  const url = avatarUrlOf(el);
  return AVATAR_ID.test(url) || DEFAULT_AVATAR.test(url);
};

/** Every participant whose avatar and name label sit in one small subtree, keyed by the user id from the avatar URL. */
export function scanNames(root: ParentNode): DomName[] {
  const avatars = [...root.querySelectorAll(AVATAR_CANDIDATES)].filter(isAvatar);
  const found = new Map<string, string>();
  for (const avatar of avatars) {
    const userId = AVATAR_ID.exec(avatarUrlOf(avatar))?.[1];
    if (userId === undefined || found.has(userId)) continue;
    let container = avatar.parentElement;
    for (let depth = 0; container !== null && depth < MAX_ANCESTORS; depth++, container = container.parentElement) {
      const held = avatars.filter((a) => container!.contains(a)).length;
      if (held !== 1) break; // more avatars only appear higher up
      const label = container.querySelector(NAME_SELECTOR);
      if (label === null) continue;
      const name = clean(label.textContent);
      if (name !== "") found.set(userId, name);
      break;
    }
  }
  return [...found].map(([userId, name]) => ({ userId, name }));
}

/** Text of the link to this call's channel (`/channels/<server>/<channel>`, or `/channels/@me/<channel>` for direct calls), else "". */
export function channelTitle(root: ParentNode, serverId: string, channelId: string): string {
  const wanted = [`/channels/${serverId}/${channelId}`, `/channels/@me/${channelId}`];
  for (const link of root.querySelectorAll("a[href]")) {
    const href = link.getAttribute("href") ?? "";
    if (!wanted.some((w) => href.endsWith(w))) continue;
    const text = clean(link.textContent);
    if (text !== "") return text;
  }
  return "";
}
