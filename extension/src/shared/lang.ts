/** Interface languages: English and Russian. */

export type Lang = "en" | "ru";

/** `ru`, `ru-RU`... -> Russian; anything else -> English. */
export function pickLang(tag: string | undefined | null): Lang {
  return tag?.toLowerCase().startsWith("ru") ? "ru" : "en";
}
