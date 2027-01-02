import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";

const testRoot = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(testRoot, "../..");
const isCi = process.env.CI === "true";

export default defineConfig({
  testDir: testRoot,
  testMatch: "*.spec.ts",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  retries: isCi ? 2 : 0,
  workers: 1,
  // Playwright empties this at the start of every run, so it must not hold the smoke evidence that
  // earlier phases leave in test-results/shared-preview for the job summary.
  outputDir: resolve(repoRoot, "test-results/shared-preview/playwright"),
  reporter: isCi
    ? [
        ["github"],
        ["json", { outputFile: resolve(repoRoot, "test-results/shared-preview/results.json") }],
        [
          "html",
          { outputFolder: resolve(repoRoot, "playwright-report/shared-preview"), open: "never" },
        ],
      ]
    : [
        ["list"],
        [
          "html",
          { outputFolder: resolve(repoRoot, "playwright-report/shared-preview"), open: "never" },
        ],
      ],
  use: {
    extraHTTPHeaders: {
      "user-agent": `splitch-shared-preview-smoke/${process.env.GITHUB_RUN_ID ?? "local"}`,
    },
    screenshot: "only-on-failure",
    // Traces record request bodies and headers, and failed runs upload them from a public
    // repository: minted PATs, the panel login password and session cookies.
    trace: "off",
  },
  // Split so the API smoke keeps running with no browser installed. Only the panel
  // project needs Chromium, and only its workflow step pays for installing it.
  projects: [
    { name: "api", testIgnore: ["panel-*.spec.ts", "mcp-oauth-*.spec.ts"] },
    {
      name: "panel",
      testMatch: "panel-*.spec.ts",
      // Without its own limit, a missing control waits out the whole test and hides the reason.
      use: { ...devices["Desktop Chrome"], actionTimeout: 15_000 },
    },
    {
      // Opt-in and never retried: a retry could register a second client with the provider.
      name: "oauth",
      testMatch: "mcp-oauth-*.spec.ts",
      retries: 0,
      use: { ...devices["Desktop Chrome"], actionTimeout: 15_000, screenshot: "off" },
    },
  ],
});
