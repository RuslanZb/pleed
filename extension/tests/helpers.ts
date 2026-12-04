import type { KeyValueStore } from "../src/background/settings";

export function memoryStore(): KeyValueStore & { data: Record<string, unknown> } {
  const data: Record<string, unknown> = {};
  return {
    data,
    async get(keys) {
      const out: Record<string, unknown> = {};
      for (const k of keys) if (k in data) out[k] = data[k];
      return out;
    },
    async set(items) {
      Object.assign(data, structuredClone(items));
    },
    async remove(keys) {
      for (const k of keys) delete data[k];
    },
  };
}

/** `chrome.permissions` with a set of granted origins; `grant`/`revoke` fire onAdded/onRemoved like the browser. */
export function fakePermissions(granted: readonly string[]) {
  const have = new Set(granted);
  const added: (() => void)[] = [];
  const removed: (() => void)[] = [];
  return {
    asked: [] as string[][],
    throwFor: null as string | null,
    async contains({ origins }: { origins: string[] }): Promise<boolean> {
      this.asked.push(origins);
      if (this.throwFor !== null && origins.includes(this.throwFor)) throw new Error("Invalid host permission pattern");
      return origins.every((o) => have.has(o));
    },
    onAdded: { addListener: (listener: () => void) => void added.push(listener) },
    onRemoved: { addListener: (listener: () => void) => void removed.push(listener) },
    grant(...origins: string[]) {
      for (const o of origins) have.add(o);
      added.forEach((l) => l());
    },
    revoke(...origins: string[]) {
      for (const o of origins) have.delete(o);
      removed.forEach((l) => l());
    },
  };
}
