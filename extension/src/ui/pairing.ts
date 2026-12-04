/** Pairing, shared by the popup and the onboarding page: the code field, its error line, and the
 *  redeem of the code with the daemon (`POST /v1/pair`). */

import { DaemonClient, DaemonError } from "../background/api";
import { loadAuth, saveToken } from "../background/settings";
import { t } from "../popup/i18n";
import { codeField } from "./code-field";
import { h } from "./dom";
import { icon } from "./icons";
import type { UiEnv } from "./env";

/** Exchanges `code` for the extension token and stores it. Returns the error to show, or null. */
export async function redeemCode(env: UiEnv, code: string): Promise<string | null> {
  try {
    const { baseUrl } = await loadAuth(env.store);
    const token = await new DaemonClient(baseUrl, null, env.fetch).pair(code);
    await saveToken(env.store, token);
  } catch (error) {
    const kind = error instanceof DaemonError ? error.kind : "unreachable";
    if (kind === "locked") return t(env.lang, "pair_locked");
    if (kind === "rejected") return t(env.lang, "pair_invalid");
    if (kind === "unreachable") return t(env.lang, "pair_offline");
    return t(env.lang, "pair_failed", { reason: error instanceof Error ? error.message : String(error) });
  }
  // The token is saved; telling the background is best effort (its next check picks it up anyway).
  await env.send({ kind: "auth_changed" }).catch(() => undefined);
  return null;
}

/** The code field with its status line. `onPaired` runs once the token is stored. */
export function pairingForm(env: UiEnv, onPaired: () => void): HTMLElement {
  const status = h("div", { class: "code-status", attrs: { role: "status", "aria-live": "polite" } });
  const show = (kind: "busy" | "error" | null, text = "") => {
    status.className = kind === "error" ? "code-status code-error" : "code-status";
    status.replaceChildren(...(kind === "busy" ? [icon("spinner", "spin"), text] : kind === "error" ? [icon("alert"), text] : []));
  };
  const field = codeField({
    label: t(env.lang, "pair_label"),
    digitLabel: (n) => t(env.lang, "pair_digit", { label: t(env.lang, "pair_label"), n }),
    onComplete: (code) => {
      void (async () => {
        field.setDisabled(true);
        show("busy", t(env.lang, "pair_checking"));
        const error = await redeemCode(env, code);
        field.setDisabled(false);
        if (error === null) {
          show(null);
          onPaired();
          return;
        }
        field.clear();
        show("error", error);
        field.focus();
      })();
    },
  });
  return h("div", { class: "pairing" }, field.root, status);
}
