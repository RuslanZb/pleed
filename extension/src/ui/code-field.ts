/**
 * The 6-digit pairing code: six boxes. Typing a digit moves on, Backspace on an empty box goes back,
 * the arrow keys move, a paste of "123 456" or "123456" (into any box) fills them all, and the sixth
 * digit submits. A paste with more digits and no clear code fills nothing.
 */

import { h } from "./dom";

export const CODE_LENGTH = 6;

/**
 * The code in pasted text: its digits when there are exactly 6 ("123 456", "12-34-56"),
 * else a lone group of 3 + 3 digits ("your code is 482 913"). Null when there is no clear code.
 */
export function codeFromPaste(text: string): string | null {
  const digits = text.replace(/\D/g, "");
  if (digits.length === CODE_LENGTH) return digits;
  if (digits.length < CODE_LENGTH) return null;
  const groups = [...text.matchAll(/(?<!\d)(\d{3})[\s-]?(\d{3})(?!\d)/g)];
  return groups.length === 1 ? groups[0]![1]! + groups[0]![2]! : null;
}

export interface CodeField {
  root: HTMLElement;
  value(): string;
  clear(): void;
  setDisabled(disabled: boolean): void;
  focus(): void;
}

export interface CodeFieldOptions {
  /** The field's accessible name ("Pairing code"). */
  label: string;
  /** Each box's accessible name; gets {label} and {n}. */
  digitLabel?: (n: number) => string;
  onComplete(code: string): void;
}

export function codeField(options: CodeFieldOptions): CodeField {
  const digitLabel = options.digitLabel ?? ((n: number) => `${options.label}, digit ${n} of ${CODE_LENGTH}`);
  const inputs = Array.from({ length: CODE_LENGTH }, (_, i) =>
    h("input", {
      type: "text",
      inputMode: "numeric",
      maxLength: CODE_LENGTH, // an autofill or a fast typist may put several digits into one box
      autocomplete: i === 0 ? "one-time-code" : "off",
      spellcheck: false,
      attrs: { "aria-label": digitLabel(i + 1), pattern: "[0-9]*" },
    }),
  );
  const root = h("div", { class: "code-field", attrs: { role: "group", "aria-label": options.label } }, ...inputs.slice(0, 3), h("span", { class: "code-sep", attrs: { "aria-hidden": "true" } }), ...inputs.slice(3));

  const value = () => inputs.map((input) => input.value).join("");
  const focusAt = (i: number) => {
    const input = inputs[Math.max(0, Math.min(CODE_LENGTH - 1, i))]!;
    input.focus();
    input.select();
  };
  const submitIfFull = () => {
    const code = value();
    if (/^\d{6}$/.test(code)) options.onComplete(code);
  };
  /** Writes `digits` from box `from` on; returns the index after the last one written. */
  const spread = (digits: string, from: number): number => {
    let at = from;
    for (const digit of digits) {
      if (at >= CODE_LENGTH) break;
      inputs[at]!.value = digit;
      at++;
    }
    return at;
  };

  inputs.forEach((input, i) => {
    input.addEventListener("input", () => {
      const digits = input.value.replace(/\D/g, "");
      input.value = "";
      if (!digits) return;
      const next = spread(digits, i);
      if (next < CODE_LENGTH) focusAt(next);
      else inputs[CODE_LENGTH - 1]!.focus();
      submitIfFull();
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Backspace" && input.value === "" && i > 0) {
        event.preventDefault();
        inputs[i - 1]!.value = "";
        focusAt(i - 1);
      } else if (event.key === "ArrowLeft" && i > 0) {
        event.preventDefault();
        focusAt(i - 1);
      } else if (event.key === "ArrowRight" && i < CODE_LENGTH - 1) {
        event.preventDefault();
        focusAt(i + 1);
      } else if (event.key === "Enter") {
        submitIfFull();
      }
    });
    input.addEventListener("focus", () => input.select());
  });

  root.addEventListener("paste", (event) => {
    const data = (event as ClipboardEvent).clipboardData?.getData("text") ?? "";
    const code = codeFromPaste(data);
    const all = data.replace(/\D/g, "");
    // A few digits fill the boxes (the rest is typed); more than a code and no clear one fill
    // nothing: six of them in the boxes would be one Enter away from a wasted attempt.
    const digits = code ?? (all.length < CODE_LENGTH ? all : "");
    if (!all) return;
    event.preventDefault();
    for (const input of inputs) input.value = "";
    const next = spread(digits, 0);
    focusAt(Math.min(next, CODE_LENGTH - 1));
    // Every wrong try costs one of the daemon's few attempts: submit only a clear code.
    if (code !== null) submitIfFull();
  });

  return {
    root,
    value,
    clear() {
      for (const input of inputs) input.value = "";
    },
    setDisabled(disabled) {
      for (const input of inputs) input.disabled = disabled;
    },
    focus: () => focusAt(Math.min(value().length, CODE_LENGTH - 1)),
  };
}
