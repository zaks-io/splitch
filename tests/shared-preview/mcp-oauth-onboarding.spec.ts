import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "@playwright/test";
import {
  oauthNotRun,
  oauthPrerequisiteGap,
  proveOAuthOnboarding,
} from "../../scripts/dark-launch/oauth-onboarding.mjs";
import { assertNoCredentials } from "../../scripts/lib/redact-credentials.mjs";
import { verifyHealthObservation } from "../../scripts/lib/shared-preview-deployment-evidence.mjs";
import { mcpAuthorizationServer } from "../../scripts/lib/shared-preview-mcp-issuer.mjs";
import { authorizeInBrowser } from "./oauth-browser";
import { submitAuthKitCredentials } from "./panel-login";
import { readPanelCredentials, readSmokeConfig, type SmokeConfig } from "./smoke-config";

const REDIRECT_URI =
  process.env.SPLITCH_SMOKE_OAUTH_REDIRECT_URI ?? "http://127.0.0.1:8976/callback";
const reportPath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../test-results/shared-preview/oauth-onboarding.json",
);

/**
 * Opt-in hosted proof that a person can connect an MCP client through OAuth. It signs in, and
 * registers a client unless SPLITCH_SMOKE_OAUTH_CLIENT_ID names one, so it needs its own approval
 * and SPLITCH_SMOKE_OAUTH_ONBOARDING=1. It refuses to run against the production sign-in service.
 */
test("an MCP client onboards through OAuth for the exact MCP resource", async ({ context }) => {
  test.setTimeout(240_000);
  const gap = oauthPrerequisiteGap({
    previewIssuer: mcpAuthorizationServer("shared-preview"),
    productionIssuer: mcpAuthorizationServer("production"),
    requested: process.env.SPLITCH_SMOKE_OAUTH_ONBOARDING === "1",
  });
  if (gap) {
    writeReport(oauthNotRun(gap));
    test.skip(true, gap);
  }

  const config = readSmokeConfig();
  const credentials = readPanelCredentials();
  writeReport({ kind: "oauth_authorization_code", status: "failed", proofObligation: "pending" });
  await expectDeployedMcp(config);
  const proof = await proveOAuthOnboarding({
    config,
    redirectUri: REDIRECT_URI,
    clientId: process.env.SPLITCH_SMOKE_OAUTH_CLIENT_ID,
    authorize: authorizeInBrowser(context, REDIRECT_URI, (current) =>
      submitAuthKitCredentials(current, credentials),
    ),
  });
  await expectDeployedMcp(config);
  writeReport({ ...proof, deployedCommitSha: config.expectedCommitSha });
});

/** Checked on both sides of the exchange, so a deploy in between can't be credited with it. */
async function expectDeployedMcp(config: SmokeConfig): Promise<void> {
  const route = config.healthRoutes.find(({ surface }) => surface === "MCP");
  if (!route) throw new Error("smoke config has no MCP health route");
  const response = await fetch(route.url, { signal: AbortSignal.timeout(30_000) });
  verifyHealthObservation({
    body: await response.json(),
    expectedCommitSha: config.expectedCommitSha,
    expectedPlatformTarget: config.expectedPlatformTarget,
    route,
  });
}

function writeReport(report: object): void {
  const text = `${JSON.stringify(report, null, 2)}\n`;
  assertNoCredentials(text, [process.env.SPLITCH_SMOKE_PANEL_PASSWORD]);
  mkdirSync(dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, text);
}
