// Entry of page.js (MAIN world, document_start): wires the core, the recorders and the platform
// adapters. The core attaches the first adapter whose `matches` accepts the page.
import type { Adapter } from "./adapters/types";
import { createMeetAdapter } from "./adapters/meet";
import { createTelemostAdapter } from "./adapters/telemost";
import { createDiscordAdapter } from "./adapters/discord";
import { createZoomAdapter } from "./adapters/zoom";
import { Core, type CoreWindow } from "./core";
import { createRecorders } from "./recorder";

export const adapters: readonly Adapter[] = [createMeetAdapter(), createTelemostAdapter(), createDiscordAdapter(), createZoomAdapter()];

if (typeof window !== "undefined" && "document" in globalThis) {
  const win = window as unknown as CoreWindow;
  new Core({
    win,
    adapters,
    recorders: () => createRecorders(window, Date.now, (...args) => console.warn("[pleed]", ...args)),
  }).start();
}
