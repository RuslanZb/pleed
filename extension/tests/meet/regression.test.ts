/**
 * Real capture regression: the collections and sync payloads of a v1 test call (two scripted
 * guests and the owner) live only in the gitignored `tests/fixtures/private/`. Skipped when that
 * fixture file is missing (CI, a fresh clone).
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { MeetDirectory, extractFacts, inflate } from "../../src/page/adapters/meet/collections";
import { decodeSyncText } from "../../src/page/adapters/meet/sync";

const PRIVATE = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "private");
const FILE = join(PRIVATE, "meet-20261203-225033.json");
const hasFixture = existsSync(FILE);

interface Payload {
  kind: "collections" | "sync";
  inflated?: boolean;
  b64?: string;
  text?: string;
}

describe.skipIf(!hasFixture)("real capture regression", () => {
  it("real capture regression: v1 session 20261203-225033 names Анна, Борис and a self device", async () => {
    const { payloads } = JSON.parse(readFileSync(FILE, "utf8")) as { payloads: Payload[] };
    expect(payloads.some((p) => p.kind === "collections")).toBe(true);
    expect(payloads.some((p) => p.kind === "sync")).toBe(true);
    const directory = new MeetDirectory();
    for (const payload of payloads) {
      if (payload.kind === "collections") {
        // v1 stored them inflated; compress again so the channel path (gzip magic, inflate) runs
        const wire = gzipSync(Buffer.from(payload.b64!, "base64"));
        const { bytes, inflated } = await inflate(new Uint8Array(wire));
        expect(inflated).toBe(true);
        directory.absorb(extractFacts(bytes));
      } else {
        const bytes = decodeSyncText(payload.text!);
        expect(bytes).not.toBeNull();
        directory.absorb(extractFacts(bytes!));
      }
    }
    const entries = directory.snapshot();
    const byName = new Map(entries.filter((e) => e.name).map((e) => [e.name!, e]));
    // each guest's audio CSRC maps to their device
    expect(byName.get("Анна")?.sources).toEqual(["2406375204"]);
    expect(byName.get("Борис")?.sources).toEqual(["2744197215"]);
    const self = entries.filter((e) => e.is_self);
    expect(self).toHaveLength(1);
    expect(self[0]!.name).toBeTruthy();
    expect(self[0]!.participant).not.toBe(byName.get("Анна")!.participant);
    expect(self[0]!.participant).not.toBe(byName.get("Борис")!.participant);
  });
});
