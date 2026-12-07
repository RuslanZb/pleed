/**
 * What the popup and the onboarding page need from the browser, behind one interface: the pages
 * run under test with a fake, and `chromeEnv()` is the real thing (Chrome and Firefox alike).
 */

import { DaemonClient, type FetchLike } from "../background/api";
import { chromeLocalStore, loadAuth, type KeyValueStore } from "../background/settings";
import { browserOf } from "../shared/browser";
import type { ToBackground, ToPage } from "../shared/messages";
import { uiLang, type Lang } from "../popup/i18n";

export interface UiEnv {
  lang: Lang;
  /** This extension's version (the manifest's). */
  extensionVersion: string;
  /** This build's id (`shared/build.ts`); default: the running build's. */
  buildId?: string;
  store: KeyValueStore;
  fetch: FetchLike;
  send<T>(message: ToBackground): Promise<T>;
  activeTabId(): Promise<number | undefined>;
  /** The URL of the active tab; undefined when the browser hides it (no host permission for the site). */
  activeTabUrl(): Promise<string | undefined>;
  startLocalDaemon?(): Promise<boolean>;
  /** `permissions.request`: must be called straight from a click handler (a user gesture). */
  requestPermissions(origins: string[]): Promise<boolean>;
  /** Undefined when the tab has no content script of ours (not a call page). */
  sendToTab<T>(tabId: number, message: ToPage): Promise<T | undefined>;
  openTab(url: string): void;
  extensionUrl(path: string): string;
  platformInfo(): Promise<{ os: string; arch: string }>;
  copy(text: string): Promise<void>;
  closeWindow(): void;
}

export function chromeEnv(): UiEnv {
  const nativeLaunch = chrome.runtime.getManifest().permissions?.includes("nativeMessaging") &&
    browserOf(navigator.userAgent).startsWith("chrome/");
  return {
    lang: uiLang(),
    extensionVersion: chrome.runtime.getManifest().version,
    store: chromeLocalStore(),
    fetch: (input, init) => fetch(input, init),
    send: <T>(message: ToBackground) => chrome.runtime.sendMessage(message) as Promise<T>,
    async activeTabId() {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      return tab?.id;
    },
    async activeTabUrl() {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      return tab?.url;
    },
    ...(nativeLaunch ? {
      async startLocalDaemon() {
        const answer: unknown = await chrome.runtime.sendNativeMessage("org.pleed.launch", { action: "start" });
        return typeof answer === "object" && answer !== null && "ok" in answer && answer.ok === true;
      },
    } : {}),
    requestPermissions: (origins) => chrome.permissions.request({ origins }),
    async sendToTab<T>(tabId: number, message: ToPage) {
      try {
        return (await chrome.tabs.sendMessage(tabId, message)) as T | undefined;
      } catch {
        return undefined; // no content script in this tab
      }
    },
    openTab: (url) => void chrome.tabs.create({ url }),
    extensionUrl: (path) => chrome.runtime.getURL(path),
    platformInfo: () => chrome.runtime.getPlatformInfo(),
    copy: (text) => navigator.clipboard.writeText(text),
    closeWindow: () => window.close(),
  };
}

/** A daemon client with the stored pairing. */
export async function daemonClient(env: UiEnv): Promise<{ api: DaemonClient; paired: boolean }> {
  const auth = await loadAuth(env.store);
  return { api: new DaemonClient(auth.baseUrl, auth.token, env.fetch), paired: auth.token !== null };
}
