import { browserOf } from "../shared/browser";

/** Present only in the unpacked Chrome build. Call only in response to a recording action. */
export function nativeLauncher(): (() => Promise<boolean>) | undefined {
  if (!chrome.runtime.getManifest().permissions?.includes("nativeMessaging") ||
    !browserOf(navigator.userAgent).startsWith("chrome/")) return undefined;
  return async () => {
    if ((await chrome.runtime.getPlatformInfo()).os !== "win") return false;
    const answer: unknown = await chrome.runtime.sendNativeMessage("org.pleed.launch", { action: "start" });
    return typeof answer === "object" && answer !== null && "ok" in answer && answer.ok === true;
  };
}
