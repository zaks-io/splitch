import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/**
 * Stryker runs the suite from a sandbox copy of the package, where the
 * `../../contracts/src` imports behind the contract-surface mirrors no longer
 * reach the workspace. This config resolves them through the linked
 * `@splitch/contracts` package instead. It runs only the Sentry v11 project:
 * the v10 project repeats one suite against an older peer.
 */
const contractsSource = dirname(fileURLToPath(import.meta.resolve("@splitch/contracts")));

export default defineConfig({
  mode: "sentry-v11",
  resolve: {
    alias: [{ find: /^(?:\.\.\/)+contracts\/src\//, replacement: `${contractsSource}/` }],
  },
  test: {
    include: ["src/**/*.{test,spec}.ts"],
    passWithNoTests: true,
  },
});
