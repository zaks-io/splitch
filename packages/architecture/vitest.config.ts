import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    passWithNoTests: false,
    // The per-Worker access tests keep every CPU busy, so a model load in another file's hook can
    // take longer than vitest's 10 second default.
    hookTimeout: 60_000,
    testTimeout: 60_000,
  },
});
