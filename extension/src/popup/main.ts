/** Popup entry: mounts the popup with the real browser APIs. */

import { chromeEnv } from "../ui/env";
import { mountPopup } from "./popup";

const env = chromeEnv();
document.documentElement.lang = env.lang;
mountPopup(document.getElementById("app") as HTMLElement, env);
