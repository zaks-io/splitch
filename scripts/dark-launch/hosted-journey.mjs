/** The hosted dark-launch journey: discovery, consecutive product runs, Results and cleanup. */

import { throwPrimaryWithCleanup } from "./cleanup-failures.mjs";
import { runBalancedExperimentSimulation } from "./experiment-simulation.mjs";
import {
  assertRevokedCredential,
  cleanupDeferredRuns,
  findOrphanedDarkLaunchApps,
  RESULT_REREAD_DELAY_MS,
} from "./hosted-cleanup.mjs";
import {
  assertExposureHealth,
  assertToolParity,
  pollResults,
  summarizeExposureHealth,
} from "./hosted-results.mjs";
import { PROPAGATION_WINDOW_MS, runDarkLaunchJourney } from "./journey.mjs";
import { createMcpClient, discoverMcp } from "./mcp-client.mjs";
import { runExternalResolve, runExternalTrack } from "./pack-consumer.mjs";

/** Runs with any MCP bearer `token`; the caller owns minting and revoking it. */
export async function runHostedJourney({ config, consumer, runs, token }) {
  const runResults = [];
  let cleanupResults = [];
  const discovery = await discoverMcp(config);
  const mcp = createMcpClient(config, token);
  const toolParity = assertToolParity(await mcp.listTools());
  const organizations = await mcp.callTool("organizations_list", {});
  const organizationItems = Array.isArray(organizations)
    ? organizations
    : (organizations.items ?? []);
  if (!organizationItems.some((organization) => organization.id === config.smokeOrgId)) {
    throw new Error("organizations_list did not discover the seeded smoke Organization");
  }
  let journeyFailure;
  try {
    for (let index = 0; index < runs; index += 1) {
      const runId = `${config.runId}-r${index + 1}`;
      let observedResults;
      const result = await runDarkLaunchJourney({
        fetch,
        orgId: config.smokeOrgId,
        controlPlaneBaseUrl: config.controlPlaneBaseUrl,
        evaluationBaseUrl: config.evaluationBaseUrl,
        foreignOrgId: config.foreignOrgId,
        runId,
        propagationWindowMs: PROPAGATION_WINDOW_MS,
        cleanupStabilityWindowMs: RESULT_REREAD_DELAY_MS,
        deferCleanup: true,
        callTool: mcp.callTool,
        callToolResult: mcp.callToolResult,
        resolve: (action, options) => runExternalResolve(consumer, action, options),
        assertCredentialRevoked: ({ clientKey, flagKey }) =>
          assertRevokedCredential(consumer, config.evaluationBaseUrl, clientKey, flagKey),
        assertVerifyClean: async ({ appId, environmentId, experimentId, runId: liveRunId }) => {
          const results = await pollResults(mcp, {
            appId,
            environmentId,
            experimentId,
            runId: liveRunId,
          });
          assertExposureHealth(results, 0);
        },
        assertEvaluateObservation: async ({
          appId,
          environmentId,
          first,
          retry,
          experimentId,
          runId: liveRunId,
        }) => {
          if (first.reason === "ERROR" || retry.reason === "ERROR") {
            throw new Error("evaluate observation failed loud");
          }
          if (first.value !== retry.value) {
            throw new Error("retry-safe evaluate returned a different Variant");
          }
          const results = await pollResults(
            mcp,
            {
              appId,
              environmentId,
              experimentId,
              runId: liveRunId,
            },
            1,
          );
          assertExposureHealth(results, 1);
          observedResults = results;
        },
      });
      const runResult = {
        runId,
        appKey: result.keys.appKey,
        flagKey: result.keys.flagKey,
        experimentKey: result.keys.experimentKey,
        exposureHealth: summarizeExposureHealth(observedResults),
        negativeProofs: result.negativeProofs,
        resultScope: {
          appId: result.resources.appId,
          environmentId: result.resources.environmentId,
          experimentId: result.resources.experimentId,
          runId: result.resources.runId,
        },
        cleanup: result.cleanup,
        steps: result.steps,
      };
      runResults.push(runResult);
      runResult.experimentSimulation = await runBalancedExperimentSimulation({
        appId: result.resources.appId,
        environmentId: result.resources.environmentId,
        clientKey: result.resources.clientKeyMaterial,
        evaluationBaseUrl: config.evaluationBaseUrl,
        runId,
        propagationWindowMs: PROPAGATION_WINDOW_MS,
        callTool: mcp.callTool,
        callToolResult: mcp.callToolResult,
        resolve: (action, options) => runExternalResolve(consumer, action, options),
        track: (options) => runExternalTrack(consumer, options),
      });
    }

    for (const run of runResults) {
      const finalResults = await pollResults(mcp, run.resultScope, 1);
      assertExposureHealth(finalResults, 1);
      run.exposureHealth = summarizeExposureHealth(finalResults);
    }
  } catch (error) {
    journeyFailure = error;
  }

  let cleanupFailure;
  try {
    cleanupResults = await cleanupDeferredRuns(runResults);
  } catch (error) {
    cleanupFailure = error;
  }
  throwPrimaryWithCleanup(
    journeyFailure,
    cleanupFailure ? [cleanupFailure] : [],
    "hosted onboarding journey failed and cleanup also failed",
  );

  const orphanScans = await findOrphanedDarkLaunchApps(config, mcp);
  const orphanedApps = orphanScans.flat();

  return { cleanupResults, discovery, orphanedApps, orphanScans, runResults, toolParity };
}
