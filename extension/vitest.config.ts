import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    // build.test.ts and bundle.test.ts both rebuild dist/: never at the same time.
    fileParallelism: false,
    include: ["tests/**/*.test.ts"],
    setupFiles: ["tests/setup.ts"],
  },
});
