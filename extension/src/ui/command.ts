/** A shell command to type, with a copy button. */

import { t } from "../popup/i18n";
import { h } from "./dom";
import type { UiEnv } from "./env";
import { icon } from "./icons";

const COPIED_MS = 1500;

export function commandLine(env: UiEnv, command: string): HTMLElement {
  const label = t(env.lang, "copy");
  const button = h("button", { type: "button", class: "btn btn-ghost btn-icon", title: label, attrs: { "aria-label": label } }, icon("copy"));
  button.addEventListener("click", () => {
    void env.copy(command).then(() => {
      const done = t(env.lang, "copied");
      button.replaceChildren(icon("check"));
      button.classList.add("copied");
      button.setAttribute("aria-label", done);
      button.title = done;
      setTimeout(() => {
        button.replaceChildren(icon("copy"));
        button.classList.remove("copied");
        button.setAttribute("aria-label", label);
        button.title = label;
      }, COPIED_MS);
    }, () => undefined);
  });
  return h("div", { class: "cmd" }, h("span", { class: "cmd-prompt", attrs: { "aria-hidden": "true" } }, "$"), h("code", {}, command), button);
}
