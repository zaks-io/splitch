import { WorkerEntrypoint } from "cloudflare:workers";
import {
  createHealthResponse,
  getRoute,
  parsePlatformTarget,
  routesDelegatedTo,
} from "@splitch/contracts";
import {
  createWorkerObservability,
  workerEmitter,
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
  type RateLimiter,
} from "@splitch/worker-runtime";
import { createApp } from "./app";
import type { AnalysisWorkerEnv } from "./env";
import { AppRunAttentionDurableObject, appRunAttention } from "./run-attention-do";
import { runScheduledSnapshot } from "./scheduled";
import { createTinybirdCopyTransport, createTinybirdReadTransport } from "./tinybird";
import { deleteAppIdentityData } from "./tinybird-app-identity-reset";
import { createTinybirdDeleteTransport } from "./tinybird-delete";

const allowLimiter: RateLimiter = () => ({ limited: false });
/** The operations `api.splitch.dev` may hand this Worker over the binding (ADR-0046). */
const delegatedRoutes = routesDelegatedTo("analysis-api");
const cleanupRoute = getRoute("environment_exposure_status_delete");
if (!cleanupRoute) throw new Error("analysis-api: Exposure status cleanup route is not registered");
const entityPrivacyRoutes = [
  "entity_analysis_privacy_export",
  "entity_analysis_privacy_suppress",
  "entity_analysis_privacy_delete",
].map((operationId) => {
  const route = getRoute(operationId);
  if (!route) throw new Error(`analysis-api: ${operationId} route is not registered`);
  return route;
});
const attentionRoute = getRoute("analysis_run_attention_batch");
if (!attentionRoute) throw new Error("analysis-api: Run attention route is not registered");
const bindingRoutes = [...delegatedRoutes, cleanupRoute, attentionRoute, ...entityPrivacyRoutes];
const service = "splitch-analysis-api";

const handler = {
  async fetch(request, env, ctx): Promise<Response> {
    return handleRequest(request, env, ctx);
  },

  scheduled(event, env, ctx): void {
    runScheduled(event, env, ctx);
  },
} satisfies ExportedHandler<AnalysisWorkerEnv>;

export default wrapWorkerHandler(handler, {
  surface: "analysis-api",
  health: {
    paths: ["/", "/health"],
    respond(env) {
      const platformTarget = parsePlatformTarget(env.SPLITCH_PLATFORM_TARGET);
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
} satisfies ExportedHandler<AnalysisWorkerEnv>;

/** Binding-only entrypoint for reads the Control Plane Worker already authorized. */
export class ControlPlaneEntrypoint extends WorkerEntrypoint<AnalysisWorkerEnv> {
  override async fetch(request: Request): Promise<Response> {
    return wrapWorkerHandler(controlPlaneHandler, { surface: "analysis-api" }).fetch(
      request as Parameters<typeof controlPlaneHandler.fetch>[0],
      this.env,
      this.ctx,
    );
  }

  async purgeAppIdentityAnalytics(
    appId: string,
    destroyedVersions: readonly string[],
    resetId: string,
  ): Promise<string> {
    return purgeAppIdentityAnalytics(this.env, appId, destroyedVersions, resetId);
  }
}

async function purgeAppIdentityAnalytics(
  env: AnalysisWorkerEnv,
  appId: string,
  destroyedVersions: readonly string[],
  resetId: string,
): Promise<string> {
  const proof = await deleteAppIdentityData(env, appId, destroyedVersions, resetId);
  await appRunAttention(env, appId).reset();
  return proof;
}

type AnalysisRequestAuthority = { kind: "control-plane"; identity: DelegatedIdentity };

async function handleRequest(
  request: Request,
  env: AnalysisWorkerEnv,
  ctx: ExecutionContext,
  authority?: AnalysisRequestAuthority,
): Promise<Response> {
  const app = createApp({
    door: authority ? "binding" : "public",
    authResolver: requestAuthResolver(authority),
    rateLimiter: allowLimiter,
    runAttention: (appId) => appRunAttention(env, appId),
    invalidateRunAttention: (appId) => appRunAttention(env, appId).invalidateEvidence(),
    tinybird: createTinybirdReadTransport(env),
    tinybirdDelete: createTinybirdDeleteTransport(env),
    platformTarget: env.SPLITCH_PLATFORM_TARGET,
    observability: createWorkerObservability(
      env,
      workerObservabilityWithWaitUntil("analysis-api", ctx),
    ),
  });
  return app.fetch(request, env);
}

function requestAuthResolver(authority: AnalysisRequestAuthority | undefined) {
  if (authority?.kind === "control-plane") {
    return delegatedAuthResolver(authority.identity);
  }
  // This Worker surfaces no route of its own (ADR-0046): `/results` and `/usage`
  // are addressed at the Control Plane, which authorizes the caller and forwards
  // over the binding carrying an identity. The public door therefore mounts an
  // empty table and has no credential to verify -- building a real verifier here
  // would only turn a dropped var into a 500 on a hostname that must 404.
  return refuseUnauthorized;
}

const refuseUnauthorized: AuthResolver = () => ({ ok: false, reason: "UNAUTHORIZED" });

function runScheduled(
  event: ScheduledController,
  env: AnalysisWorkerEnv,
  ctx: ExecutionContext,
): void {
  const axiomEmitter = workerEmitter(env, workerObservabilityWithWaitUntil("analysis-api", ctx));
  ctx.waitUntil(
    runScheduledSnapshot({
      cron: event.cron,
      logger: {
        log: (message, ...args) => {
          const fields =
            args[0] && typeof args[0] === "object" ? (args[0] as Record<string, unknown>) : {};
          axiomEmitter.log("info", String(message), fields);
        },
        error: (message, ...args) => {
          const fields =
            args[0] && typeof args[0] === "object" ? (args[0] as Record<string, unknown>) : {};
          axiomEmitter.log("error", String(message), fields);
        },
      },
      scheduledTimeMs: event.scheduledTime,
      tinybird: createTinybirdCopyTransport(env),
    }),
  );
}

/**
 * The replay-guard Durable Object class stays exported while its namespace stays
 * bound: MCP now reaches this Worker only through the Control Plane, so nothing
 * claims a replay id here, but dropping a Durable Object class needs its own
 * `deleted_classes` migration.
 */
export { AppRunAttentionDurableObject, McpDelegationReplayDurableObject };
