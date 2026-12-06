import { tracing, WorkerEntrypoint } from "cloudflare:workers";
import {
  type ConvexServerExposureItem,
  createHealthResponse,
  getRoute,
  requirePlatformTarget,
  routesDelegatedTo,
} from "@splitch/contracts";
import { createPerformanceSpanRecorder } from "@splitch/observability/performance-spans";
import {
  createWorkerFaultReporter,
  createWorkerObservability,
  workerObservabilityWithWaitUntil,
  wrapWorkerHandler,
} from "@splitch/observability/worker";
import {
  type AuthResolver,
  type DelegatedIdentity,
  delegatedAuthResolver,
  delegatedIdentityFor,
  McpDelegationReplayDurableObject,
  notDelegatedResponse,
  type Principal,
} from "@splitch/worker-runtime";
import { createApp } from "./app";
import {
  completeAppIdentityReset,
  purgeAppIdentityAssignments,
  purgeAppIdentityRetryClaims,
} from "./app-identity-reset";
import { AssignmentStoreDurableObjectV2 } from "./assignment/assignment-store-do";
import { DurableHoldoverWriteAppInventoryClient } from "./assignment/holdover-write-app-inventory-client";
import { HoldoverWriteAppInventoryDurableObject } from "./assignment/holdover-write-app-inventory-do";
import { DurableHoldoverWriteCoordinator } from "./assignment/holdover-write-outbox";
import {
  requiredHoldoverWriteAppInventoryBinding,
  requiredHoldoverWriteOutboxBinding,
} from "./assignment/holdover-write-outbox-binding";
import { HoldoverWriteOutboxDurableObject } from "./assignment/holdover-write-outbox-do";
import { KvAssignmentStore } from "./assignment/kv-assignment-store";
import {
  makeControlPlaneAuthResolver,
  makeEvaluationControlPlaneJwksVerifier,
  makeSessionStore,
} from "./control-plane-auth";
import { makeDataPlaneAuthResolver } from "./data-plane-auth";
import type { ConvexControlPlaneBinding, EvaluationApiEnv } from "./env";
import { makeEvaluationRateLimiter } from "./evaluation-rate-limit";
import { EvaluationUsageCounter } from "./evaluation-usage-counter";
import { makeHttpEvaluationUsageSink } from "./evaluation-usage-sink";
import { makeHttpExposureIngestSink } from "./exposure-redemption";
import { DurableExposureRedemptionClaimStore } from "./exposure-redemption-claim";
import { requiredExposureRedemptionClaimsBinding } from "./exposure-redemption-claims-binding";
import { ExposureRedemptionClaimDurableObject } from "./exposure-redemption-do";
import { observedKvReads } from "./kv-read-spans";
import { makeEnvSaltStore } from "./local-salt-store";
import { exposureTicketKeyFromEnv } from "./local-ticket-key";
import { runtimeKvProvider } from "./provider/runtime-provider";

const service = "splitch-evaluation-api";
const usageCounter = new EvaluationUsageCounter();

/** The operations `api.splitch.dev` may hand this Worker over the binding (ADR-0046). */
const delegatedRoutes = routesDelegatedTo("evaluation-api");
const holdoverWriteOutboxCleanupRoute = getRoute("holdover_write_outbox_delete");
if (!holdoverWriteOutboxCleanupRoute) {
  throw new Error("evaluation-api: holdover write outbox cleanup route is not registered");
}
const entityAssignmentPrivacyExportRoute = getRoute("entity_assignment_privacy_export");
const entityAssignmentPrivacyDeleteRoute = getRoute("entity_assignment_privacy_delete");
if (!entityAssignmentPrivacyExportRoute || !entityAssignmentPrivacyDeleteRoute) {
  throw new Error("evaluation-api: entity assignment privacy routes are not registered");
}
const bindingRoutes = [
  ...delegatedRoutes,
  holdoverWriteOutboxCleanupRoute,
  entityAssignmentPrivacyExportRoute,
  entityAssignmentPrivacyDeleteRoute,
];

const handler = {
  async fetch(request, env, ctx): Promise<Response> {
    return handleRequest(request, env, ctx);
  },
} satisfies ExportedHandler<EvaluationApiEnv>;

export default wrapWorkerHandler(handler, {
  surface: "evaluation-api",
  health: {
    paths: ["/", "/health"],
    respond(env) {
      const platformTarget = requirePlatformTarget(env.SPLITCH_PLATFORM_TARGET);
      makeEnvSaltStore(env);
      return Response.json(
        createHealthResponse(service, platformTarget, env.SPLITCH_DEPLOYED_COMMIT_SHA),
      );
    },
  },
});

const controlPlaneHandler = {
  async fetch(request, env, ctx): Promise<Response> {
    const identity = delegatedIdentityFor(request, bindingRoutes);
    if (!identity) return notDelegatedResponse(request);
    return handleRequest(request, env, ctx, { kind: "control-plane", identity });
  },
} satisfies ExportedHandler<EvaluationApiEnv>;

/**
 * Binding-only entrypoint for `flags_test_eval`. The operation takes a
 * control-plane token, so it is addressed at `api.splitch.dev` even though this
 * Worker executes it, and the Control Plane hands it over having already
 * authorized the caller (ADR-0046).
 */
export class ControlPlaneEntrypoint extends WorkerEntrypoint<EvaluationApiEnv> {
  override async fetch(request: Request): Promise<Response> {
    return wrapWorkerHandler(controlPlaneHandler, { surface: "evaluation-api" }).fetch(
      request as Parameters<typeof controlPlaneHandler.fetch>[0],
      this.env,
      this.ctx,
    );
  }

  purgeAppIdentityAssignments(
    appId: string,
    resetId: string,
    destroyedVersions: readonly string[],
  ): Promise<string> {
    return purgeAppIdentityAssignments(this.env, appId, resetId, destroyedVersions);
  }

  purgeAppIdentityRetryClaims(appId: string, environmentIds: readonly string[]): Promise<string> {
    return purgeAppIdentityRetryClaims(this.env, appId, environmentIds);
  }

  completeAppIdentityReset(appId: string, resetId: string, identityVersion: string): Promise<void> {
    return completeAppIdentityReset(this.env, appId, resetId, identityVersion);
  }
}

type EvaluationRequestAuthority = { kind: "control-plane"; identity: DelegatedIdentity };

async function handleRequest(
  request: Request,
  env: EvaluationApiEnv,
  ctx: ExecutionContext,
  authority?: EvaluationRequestAuthority,
): Promise<Response> {
  const url = new URL(request.url);
  const platformTarget = requirePlatformTarget(env.SPLITCH_PLATFORM_TARGET);
  const saltStore = makeEnvSaltStore({
    ...env,
    CONFIG_STORE: observedKvReads(env.CONFIG_STORE, tracing, "configuration"),
  });

  const exposureRedemptionClaims = requiredExposureRedemptionClaimsBinding(
    env.EXPOSURE_REDEMPTION_CLAIMS,
  );
  const holdoverWriteOutbox = requiredHoldoverWriteOutboxBinding(env.HOLDOVER_WRITE_OUTBOX);
  const holdoverWriteAppInventory = new DurableHoldoverWriteAppInventoryClient(
    requiredHoldoverWriteAppInventoryBinding(env.HOLDOVER_WRITE_APP_INVENTORY),
  );
  const reportFault = createWorkerFaultReporter(
    env,
    workerObservabilityWithWaitUntil("evaluation-api", ctx),
  );
  const assignmentStore = new KvAssignmentStore(
    observedKvReads(env.ASSIGNMENTS_KV, tracing, "assignments"),
    env.ASSIGNMENT_STORE_WRITER,
    saltStore,
    undefined,
    requiredHoldoverWriteAppInventoryBinding(env.HOLDOVER_WRITE_APP_INVENTORY),
  );
  const app = createApp({
    door: authority ? "binding" : "public",
    authResolver: requestAuthResolver(env, url, authority),
    dataPlaneAuthResolver: makeDataPlaneAuthResolver(
      observedKvReads(env.CREDENTIAL_STORE, tracing, "credentials"),
    ),
    rateLimiter: makeEvaluationRateLimiter(env.EVALUATION_RATE_LIMITER),
    delegationBindings: {
      "event-ingest-api": env.EVENT_INGEST,
      "control-plane-api": env.CONTROL_PLANE_API,
    },
    provider: runtimeKvProvider(
      env,
      (breach) => reportFault("flag_config_propagation_breach", { ...breach }),
      tracing,
      (promise) => ctx.waitUntil(promise),
    ),
    assignmentStore,
    firstExposure: assignmentStore,
    holdoverWrite: new DurableHoldoverWriteCoordinator(holdoverWriteOutbox),
    holdoverWriteOutboxCleanup: {
      assignmentsKv: env.ASSIGNMENTS_KV,
      holdoverWriteOutbox,
      holdoverWriteAppInventory,
    },
    entityAssignmentPrivacy: {
      assignmentsKv: env.ASSIGNMENTS_KV,
      assignmentWriters: env.ASSIGNMENT_STORE_WRITER,
      holdoverWriteOutboxes: holdoverWriteOutbox,
      saltStore,
    },
    exposureAssembly: {
      saltStore,
      sourceId: () => exposureSourceId(request, env, platformTarget),
    },
    exposureTicket: {
      saltStore,
      ticketKey: exposureTicketKeyFromEnv(env),
      previousTicketKey: env.EXPOSURE_TICKET_KEY_PREVIOUS,
    },
    exposureIngestSink: makeHttpExposureIngestSink({
      endpoint: env.EVENT_INGEST_URL,
      fetcher: env.EVENT_INGEST,
      token: env.SPLITCH_EVENT_INGEST_TOKEN,
    }),
    exposureRedemptionClaims: new DurableExposureRedemptionClaimStore(exposureRedemptionClaims),
    recordUsage: (scope, admission, usageRequest, usage) =>
      usageCounter.record(
        scope,
        admission,
        usageRequest,
        usage,
        env.RAW_EVALUATIONS_QUEUE,
        (work) => ctx.waitUntil(work),
        reportFault,
      ),
    evaluationUsageSink: makeHttpEvaluationUsageSink({
      endpoint: env.EVENT_INGEST_URL,
      fetcher: env.EVENT_INGEST,
      token: env.SPLITCH_EVENT_INGEST_TOKEN,
    }),
    waitUntil: (promise) => ctx.waitUntil(promise),
    convexConfigurationResolver: makeConvexConfigurationResolver(env.CONTROL_PLANE_API),
    cloudflareConfigurationResolver: makeCloudflareConfigurationResolver(env.CONTROL_PLANE_API),
    logger: console,
    observability: createWorkerObservability(
      env,
      workerObservabilityWithWaitUntil("evaluation-api", ctx),
    ),
    spans: createPerformanceSpanRecorder(env),
  });
  return app.fetch(request, env);
}

function exposureSourceId(
  request: Request,
  env: EvaluationApiEnv,
  platformTarget: "local" | "pr-ci" | "shared-preview" | "production",
): string {
  if (env.SPLITCH_SOURCE_ID) return env.SPLITCH_SOURCE_ID;
  const colo = request.cf?.colo;
  if (typeof colo === "string" && colo.length > 0) return colo;
  if (platformTarget === "local" || platformTarget === "pr-ci") return "local";
  throw new Error("evaluation-api: Cloudflare colo is unavailable for Exposure source identity");
}

function makeCloudflareConfigurationResolver(binding: ConvexControlPlaneBinding) {
  return makeIntegrationConfigurationResolver("Cloudflare", (input) =>
    binding.loadCloudflareExposureVerificationConfigs(input),
  );
}

function makeConvexConfigurationResolver(binding: ConvexControlPlaneBinding) {
  return makeIntegrationConfigurationResolver("Convex", (input) =>
    binding.loadConvexExposureVerificationConfigs(input),
  );
}

function makeIntegrationConfigurationResolver(
  kind: "Cloudflare" | "Convex",
  load: (
    input: Parameters<ConvexControlPlaneBinding["loadConvexExposureVerificationConfigs"]>[0],
  ) => ReturnType<ConvexControlPlaneBinding["loadConvexExposureVerificationConfigs"]>,
) {
  return {
    async resolveBatch(principal: Principal, items: readonly ConvexServerExposureItem[]) {
      if (!principal.appId || !principal.environmentId)
        throw new Error(`evaluation-api: ${kind} Exposure principal has no Environment scope`);
      return load({
        appId: principal.appId,
        environmentId: principal.environmentId,
        items: items.map((item) => ({
          installationId: item.installationId,
          flagKey: item.flagKey,
          experimentId: item.experimentId,
          runId: item.runId,
        })),
      });
    },
  };
}

/**
 * The `control-plane-token` resolver for this request. Both delegated kinds are
 * binding-only: the Worker on the other side already authorized the caller, so
 * what arrives is an identity to trust rather than a credential to verify. A
 * request that came in over the public hostname still goes through JWKS.
 */
function requestAuthResolver(
  env: EvaluationApiEnv,
  url: URL,
  authority: EvaluationRequestAuthority | undefined,
): AuthResolver {
  if (authority?.kind === "control-plane") {
    return delegatedAuthResolver(authority.identity);
  }
  const controlPlaneAudience = env.CONTROL_PLANE_ORIGIN ?? url.origin;
  const jwksUri = env.AUTH_JWKS_URI ?? `${controlPlaneAudience}/.well-known/jwks.json`;
  return makeControlPlaneAuthResolver({
    verifier: makeEvaluationControlPlaneJwksVerifier({
      jwksUri,
      controlPlaneAudience,
    }),
    sessions: makeSessionStore(env.SESSION_STORE),
  });
}

/**
 * The replay-guard Durable Object class stays exported while its namespace stays
 * bound: MCP now reaches this Worker only through the Control Plane, so nothing
 * claims a replay id here, but dropping a Durable Object class needs its own
 * `deleted_classes` migration.
 */
export {
  AssignmentStoreDurableObjectV2,
  ExposureRedemptionClaimDurableObject,
  HoldoverWriteAppInventoryDurableObject,
  HoldoverWriteOutboxDurableObject,
  McpDelegationReplayDurableObject,
};
