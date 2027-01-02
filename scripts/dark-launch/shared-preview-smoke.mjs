#!/usr/bin/env node
/**
 * Shared-preview hosted dark-launch proof (SPL-148, SPL-737).
 *
 * Runs the external-product dark-launch journey and a balanced three-Variant
 * Experiment simulation twice against the pre-authorized shared-preview smoke
 * identity. Each run owns a transient App and uses only MCP and SDK product
 * surfaces. MCP is authenticated by a one-hour Personal Access Token that this
 * script mints and revokes, so a pass says nothing about browser OAuth
 * onboarding. `oauth-onboarding.mjs` owns that proof.
 *
 * Required env:
 *   SPLITCH_SMOKE_CLIENT_SECRET
 *   SPLITCH_SMOKE_COMMIT_SHA or SPLITCH_DEPLOYED_COMMIT_SHA (must match health)
 * Optional:
 *   SPLITCH_SMOKE_RUNS (default 2)
 *   SPLITCH_DARK_LAUNCH_EVIDENCE (evidence output path)
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { assertNoCredentials, redactCredentials } from "../lib/redact-credentials.mjs";
import {
  createFleetEvidence,
  requireFullCommitSha,
} from "../lib/shared-preview-deployment-evidence.mjs";
import { assertSharedPreviewOrigins } from "./experiment-simulation-assertions.mjs";
import { readConfig } from "./hosted-config.mjs";
import { runHostedJourney } from "./hosted-journey.mjs";
import { installPackedSdkConsumer } from "./pack-consumer.mjs";
import { withPersonalAccessToken } from "./personal-access-token.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const reportRoot = resolve(repoRoot, "test-results/shared-preview");
const runs = Number(process.env.SPLITCH_SMOKE_RUNS ?? "2");
const evidencePath =
  process.env.SPLITCH_DARK_LAUNCH_EVIDENCE ?? resolve(reportRoot, "dark-launch-evidence.json");

try {
  await main();
} catch (error) {
  // Node would print the raw error tree, including any response text inside it.
  console.error(
    redactCredentials(inspect(error, { depth: 8 }), [process.env.SPLITCH_SMOKE_CLIENT_SECRET]),
  );
  process.exitCode = 1;
}

async function main() {
  // Zero or NaN would skip every journey and still pass the checks around them.
  if (!Number.isInteger(runs) || runs < 1) {
    throw new Error("SPLITCH_SMOKE_RUNS must be a whole number of at least 1");
  }
  const config = readConfig();
  assertSharedPreviewOrigins({
    auth: config.authBaseUrl,
    controlPlane: config.controlPlaneBaseUrl,
    evaluation: config.evaluationBaseUrl,
    mcp: config.mcpBaseUrl,
  });
  const expectedCommitSha = requireFullCommitSha(
    process.env.SPLITCH_SMOKE_COMMIT_SHA ?? process.env.SPLITCH_DEPLOYED_COMMIT_SHA,
    "SPLITCH_SMOKE_COMMIT_SHA",
  );
  const consumer = installPackedSdkConsumer();
  let credential;
  let journey;
  try {
    journey = await withPersonalAccessToken(
      config,
      (token) => runHostedJourney({ config, consumer, runs, token }),
      (state) => {
        credential = { kind: "personal_access_token", ...state };
        writeReport(resolve(reportRoot, "dark-launch-credential.json"), credential);
        console.log(`dark-launch PAT ${state.tokenId ?? "(no id yet)"}: ${state.status}`);
      },
    );
  } finally {
    consumer.dispose();
  }

  const evidence = createFleetEvidence({
    expectedCommitSha,
    expectedPlatformTarget: "shared-preview",
    observations: await observeHealth(config.healthRoutes),
  });
  writeReport(evidencePath, {
    ...evidence,
    consumerInstall: consumer.installCommand.replace(consumer.tarballPath, "<packed-tarball.tgz>"),
    credential,
    ...summarizeJourney(journey, config),
  });
  if (journey.orphanedApps.length > 0) {
    throw new Error(
      `cleanup assertion found orphaned Apps: ${JSON.stringify(journey.orphanedApps)}`,
    );
  }
  console.log(`dark-launch smoke passed (${runs} consecutive runs)`);
  console.log(`evidence: ${evidencePath}`);
  console.log(`deployedCommitSha: ${evidence.deployedCommitSha}`);
}

async function observeHealth(routes) {
  const observations = [];
  for (const route of routes) {
    const response = await fetch(route.url);
    if (!response.ok) {
      throw new Error(`${route.surface} health returned HTTP ${response.status}`);
    }
    observations.push({ body: await response.json(), route });
  }
  return observations;
}

function summarizeJourney(journey, config) {
  const { cleanupResults, discovery, orphanedApps, orphanScans, runResults, toolParity } = journey;
  return {
    consecutiveRuns: runResults.map(({ cleanup: _cleanup, resultScope: _scope, ...run }) => run),
    cleanup: {
      orphanedApps,
      orphanedFlags: cleanupResults.some((result) => !result.flagDeleted),
      orphanedCredentials: cleanupResults.some((result) => !result.credentialRevoked),
      transientAppsDeleted:
        cleanupResults.length === runs && cleanupResults.every((result) => result.appDeleted),
      observations: { cleanupResults, orphanScans },
    },
    checks: {
      packedSdkConsumer: true,
      mcpDiscovery:
        discovery.challengeStatus === 401 && discovery.resource === `${config.mcpBaseUrl}/mcp`,
      personalAccessTokenMcp: toolParity.missing.length === 0,
      firstExposure: runResults.every(
        (run) =>
          run.exposureHealth.exposureTotal === 1 &&
          run.exposureHealth.dedupedTotal === 1 &&
          run.exposureHealth.multipleCount === 0,
      ),
      balancedExperimentSimulation: runResults.every(
        (run) =>
          Object.values(run.experimentSimulation.exposureCounts).every((count) => count === 4) &&
          run.experimentSimulation.activationRates === null &&
          run.experimentSimulation.metricResults.every(
            (result) => result.sample_size_n === 4 && result.point_estimate === 1,
          ) &&
          run.experimentSimulation.metricEventRetryDuplicate,
      ),
      negativeAuthorization: runResults.every(
        (run) =>
          run.negativeProofs.wrongApp.isolated &&
          run.negativeProofs.wrongApp.scopedMissErrorCode === "FLAG_NOT_FOUND" &&
          run.negativeProofs.revokedCredential.errorCode === "CREDENTIAL_REVOKED" &&
          run.negativeProofs.crossOrganization.writeCode === "FORBIDDEN" &&
          run.negativeProofs.crossOrganization.listCode === "FORBIDDEN",
      ),
      consecutiveRuns:
        runResults.length === runs && new Set(runResults.map((run) => run.runId)).size === runs,
    },
    mcpDiscovery: discovery,
    toolParity,
  };
}

function writeReport(path, report) {
  const text = `${JSON.stringify(report, null, 2)}\n`;
  assertNoCredentials(text, [process.env.SPLITCH_SMOKE_CLIENT_SECRET]);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
