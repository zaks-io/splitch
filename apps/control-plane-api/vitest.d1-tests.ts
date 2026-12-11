import { defineTestFileManifest } from "../../scripts/vitest-test-manifest";

export const D1_TEST_FILES = defineTestFileManifest(import.meta.url, [
  "src/scheduled-due-work.test.ts",
  "src/scheduled-minute-reads.test.ts",
  "src/convex-deployment-lifecycle.test.ts",
  "src/convex-installation-round-trips.test.ts",
  "src/app-identity-reset-runtime.test.ts",
  "src/attention-rollup-fanout.test.ts",
  "src/attention-rollup-isolation.test.ts",
  "src/attention-rollup-plan-guard.test.ts",
  "src/attention-rollup.test.ts",
  "src/control-plane-app-request.test.ts",
  "src/integration-delivery-runtime.test.ts",
  "src/panel-overview-access.test.ts",
  "src/panel-overview-experiment-bounds.test.ts",
  "src/panel-overview-flag-bounds.test.ts",
  "src/panel-overview.test.ts",
  "src/environment-selector-read.test.ts",
  "src/path-selector-authorization.test.ts",
  "src/path-selector-live-membership.test.ts",
  "src/path-selector-resolution.test.ts",
]);
