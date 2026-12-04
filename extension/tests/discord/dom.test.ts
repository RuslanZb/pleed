// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { AVATAR_ID, NAME_SELECTOR, channelTitle, scanNames } from "../../src/page/adapters/discord/dom";

const ANNA = "1000000000000000001";
const BORIS = "1000000000000000002";
const HOST = "1000000000000000003";
const GUILD = "2000000000000000001";
const CHANNEL = "3000000000000000001";

const avatarUrl = (id: string) => `https://cdn.discordapp.com/avatars/${id}/a_0123456789abcdef.webp?size=32`;
const root = (html: string): HTMLElement => {
  const el = document.createElement("div");
  el.innerHTML = html;
  document.body.append(el);
  return el;
};
const tile = (id: string, name: string) =>
  `<li class="voiceUser"><div class="avatarContainer"><img class="avatar" src="${avatarUrl(id)}"></div><span class="username_x1">${name}</span></li>`;

afterEach(() => document.body.replaceChildren());

describe("scanNames", () => {
  it("exposes the avatar pattern and the name selector", () => {
    expect(AVATAR_ID.exec(avatarUrl(ANNA))?.[1]).toBe(ANNA);
    expect(NAME_SELECTOR).toBe('[class*="username"], [class*="name_"]');
  });

  it("names keyed by avatar url", () => {
    const r = root(`<ul>${tile(ANNA, "Анна")}${tile(BORIS, "Борис")}</ul>`);
    expect(scanNames(r)).toEqual([
      { userId: ANNA, name: "Анна" },
      { userId: BORIS, name: "Борис" },
    ]);
  });

  it("server-avatar url form", () => {
    const url = `https://cdn.discordapp.com/guilds/${GUILD}/users/${HOST}/avatars/abcdef.png?size=32`;
    const r = root(`<div class="row"><img src="${url}"><span class="name_q">Ведущий</span></div>`);
    expect(scanNames(r)).toEqual([{ userId: HOST, name: "Ведущий" }]);
  });

  it("reads a css background avatar too", () => {
    const r = root(
      `<div class="row"><div class="av" style="background-image: url(&quot;${avatarUrl(ANNA)}&quot;)"></div><span class="username_z">Анна</span></div>`,
    );
    expect(scanNames(r)).toEqual([{ userId: ANNA, name: "Анна" }]);
  });

  it("default avatar is skipped", () => {
    const r = root(
      `<div class="row"><img src="https://cdn.discordapp.com/embed/avatars/3.png"><span class="username_z">Без аватара</span></div>${tile(ANNA, "Анна")}`,
    );
    expect(scanNames(r)).toEqual([{ userId: ANNA, name: "Анна" }]);
  });

  it("an ancestor with two avatars is not used for either", () => {
    const r = root(
      `<div class="pair"><img src="${avatarUrl(ANNA)}"><img src="${avatarUrl(BORIS)}"><span class="username_z">Анна и Борис</span></div>`,
    );
    expect(scanNames(r)).toEqual([]);
  });

  it("a default avatar next to an id avatar still counts as a second avatar", () => {
    const r = root(
      `<div class="pair"><img src="${avatarUrl(ANNA)}"><img src="https://cdn.discordapp.com/embed/avatars/1.png"><span class="username_z">Чьё-то</span></div>`,
    );
    expect(scanNames(r)).toEqual([]);
  });

  it("climbs at most 4 ancestors", () => {
    const nest = (levels: number) =>
      `<div class="row">${"<div>".repeat(levels)}<img src="${avatarUrl(ANNA)}">${"</div>".repeat(levels)}<span class="username_z">Анна</span></div>`;
    expect(scanNames(root(nest(3)))).toEqual([{ userId: ANNA, name: "Анна" }]); // row is the 4th ancestor
    document.body.replaceChildren();
    expect(scanNames(root(nest(4)))).toEqual([]); // row is the 5th ancestor
  });

  it("long and spaced names are cleaned", () => {
    const r = root(
      `${tile(ANNA, "  Анна \n\t  Иванова  ")}${tile(BORIS, "Б".repeat(150))}${tile(HOST, "   ")}`,
    );
    const out = scanNames(r);
    expect(out).toEqual([
      { userId: ANNA, name: "Анна Иванова" },
      { userId: BORIS, name: "Б".repeat(100) },
    ]);
  });

  it("first occurrence per id wins", () => {
    const r = root(`<ul>${tile(ANNA, "Анна")}</ul><ul>${tile(ANNA, "Другое имя")}</ul>`);
    expect(scanNames(r)).toEqual([{ userId: ANNA, name: "Анна" }]);
  });

  it("does not modify the document", () => {
    const r = root(`<ul>${tile(ANNA, "Анна")}</ul>`);
    const before = r.outerHTML;
    scanNames(r);
    expect(r.outerHTML).toBe(before);
  });
});

describe("channelTitle", () => {
  it("channel title from the channel link", () => {
    const r = root(
      `<a href="/channels/${GUILD}/999">Другой</a><a href="/channels/${GUILD}/${CHANNEL}"> <span>Общий  голосовой</span> </a>`,
    );
    expect(channelTitle(r, GUILD, CHANNEL)).toBe("Общий голосовой");
  });

  it("matches the @me form for a direct call", () => {
    const r = root(`<a href="/channels/@me/${CHANNEL}">Борис</a>`);
    expect(channelTitle(r, CHANNEL, CHANNEL)).toBe("Борис");
  });

  it("no link gives empty title", () => {
    const r = root(`<a href="/channels/${GUILD}/999">Другой</a><a href="/channels/${GUILD}/${CHANNEL}/threads">x</a>`);
    expect(channelTitle(r, GUILD, CHANNEL)).toBe("");
  });
});
