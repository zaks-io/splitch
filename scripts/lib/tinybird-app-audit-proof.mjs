import { resolveLocalBuildWorkspace } from "./tinybird-local-workspace.mjs";
import { run } from "./tinybird-process.mjs";

export async function proveAppAuditBoundary(projectDir) {
  // The endpoint token is read-only; the integration proof must also append in this workspace.
  const { origin, workspaceToken } = await resolveLocalBuildWorkspace(projectDir, "App audit");
  await run(
    "pnpm",
    [
      "--filter",
      "@splitch/control-plane-api",
      "exec",
      "vitest",
      "run",
      "--config",
      "vitest.config.audit-integration.ts",
    ],
    process.cwd(),
    {
      env: {
        SPLITCH_TEST_TINYBIRD_API_URL: origin,
        SPLITCH_TEST_TINYBIRD_TOKEN: workspaceToken,
      },
    },
  );
}
