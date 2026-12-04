/** Onboarding page entry: mounts the page with the real browser APIs. */

import { chromeEnv } from "../ui/env";
import { ot } from "./i18n";
import { mountOnboarding } from "./onboarding";

const env = chromeEnv();
document.documentElement.lang = env.lang;
document.title = ot(env.lang, "page_title");
mountOnboarding(document.getElementById("app") as HTMLElement, env);
