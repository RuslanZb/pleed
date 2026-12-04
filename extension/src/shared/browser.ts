/** `<name>/<major>` of a user agent (`chrome/120`, `firefox/142`, `edge/131`), `unknown` otherwise. */
export function browserOf(userAgent: string): string {
  // Edge's user agent also says Chrome, so it is looked for first.
  for (const [pattern, name] of [[/Firefox\/(\d+)/, "firefox"], [/Edg\/(\d+)/, "edge"], [/Chrome\/(\d+)/, "chrome"]] as const) {
    const match = pattern.exec(userAgent);
    if (match) return `${name}/${match[1]}`;
  }
  return "unknown";
}
