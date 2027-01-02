import { WorkerEntrypoint } from "cloudflare:workers";
import {
  type ConvexExposureVerificationBatchRequest,
  type ConvexExposureVerificationRequest,
  routesDelegatedTo,
} from "@splitch/contracts";
import { createRepository } from "@splitch/db";
import { createPerformanceSpanRecorder } from "@splitch/observability/performance-spans";
import { wrapWorkerHandler } from "@splitch/observability/worker";
import {
  type DelegatedIdentity,
  delegatedAuthResolver,
  delegatedIdentityFor,
  McpDelegationReplayDurableObject,
  makeDurableMcpDelegationReplayGuard,
  makeMcpDelegationAuthResolver,
  notDelegatedResponse,
} from "@splitch/worker-runtime";
import { withAppDeletionResume } from "./app-deletion-resume";
import { authJwksUri } from "./auth-jwks-config";
import { makeControlPlaneAuthResolver } from "./auth-resolver";
import { ConfigStoreDurableObject } from "./config-store-do";
import { parseControlPanelBindingOperation } from "./control-panel-operation";
import { handleControlPlaneAppRequest } from "./control-plane-app-request";
import {
  controlPanelAuthOptions,
  requiredMcpDelegationSecret,
  requiredMcpReplayBinding,
} from "./control-plane-runtime-config";
import { CredentialCacheWriterDurableObject } from "./credential-cache-writer-do";
import { handlePrivacyJobQueue, type PrivacyJobMessage } from "./entity-privacy-jobs";
import type { ControlPlaneApiEnv } from "./env";
import {
  loadCloudflareExposureVerificationConfigFromEnv,
  loadCloudflareExposureVerificationConfigsFromEnv,
  loadConvexExposureVerificationConfigFromEnv,
  loadConvexExposureVerificationConfigsFromEnv,
  resetCompromisedAppIdentityFromEnv,
} from "./exposure-verification-entrypoint";
import { controlPlaneHealthResponse } from "./health";
import { IntegrationDeliveryDurableObject } from "./integration-delivery-do";
import { integrationDeliveryWake } from "./integration-delivery-mutation";
import { handleLiveUpdateTestControl } from "./internal-routes";
import { makeCachedJwksVerifier } from "./jwks-verify";
import { PanelDelegationReplayDurableObject } from "./panel-delegation-replay-do";
import { repositoryForPanelRequest } from "./panel-request-repository";
import { withPersonalAccessTokenBearer } from "./personal-access-token-auth";
import { makePersonalAccessTokenAuthorityResolver } from "./personal-access-token-store";
import { rateLimiterForTarget } from "./rate-limit";
import { runControlPlaneScheduled } from "./scheduled";
import { makeSessionStore } from "./session-store";
import {
  handleSignedControlPanelRequest,
  type PanelProtocol,
} from "./signed-control-panel-request";
import {
  makeTokenMembershipAccess,
  resolveMcpMembershipScopes,
  withBearerMembershipCheck,
} from "./token-membership";

const handler = {
  async fetch(request, env, ctx): Promise<Response> {
    return handleRequest(request, env, ctx);
  },

  scheduled(event, env, ctx): void {
    runControlPlaneScheduled(event, env, ctx);
  },
  queue(batch, env, ctx): Promise<void> {
    return handlePrivacyJobQueue(batch, env, ctx);
  },
} satisfies ExportedHandler<ControlPlaneApiEnv, PrivacyJobMessage>;

export default wrapWorkerHandler(handler, {
  surface: "control-plane-api",
  health: { paths: ["/", "/health"], respond: controlPlaneHealthResponse },
});

const mcpHandler = bindingHandler("mcp");
const signedPanelHandler = bindingHandler("signed");

/** Binding-only entrypoint for one-operation MCP delegations. */
export class McpEntrypoint extends WorkerEntrypoint<ControlPlaneApiEnv> {
  override async fetch(request: Request): Promise<Response> {
    return wrapWorkerHandler(mcpHandler, { surface: "control-plane-api" }).fetch(
      request as Parameters<typeof mcpHandler.fetch>[0],
      this.env,
      this.ctx,
    );
  }
}

/** Binding-only V2 entrypoint used by the Control Panel for signed least-privilege delegation. */
export class SignedControlPanelEntrypoint extends WorkerEntrypoint<ControlPlaneApiEnv> {
  override async fetch(request: Request): Promise<Response> {
    return wrapWorkerHandler(signedPanelHandler, { surface: "control-plane-api" }).fetch(
      request as Parameters<typeof signedPanelHandler.fetch>[0],
      this.env,
      this.ctx,
    );
  }
}

const evaluationDelegatedRoutes = routesDelegatedTo("control-plane-api").filter(
  (route) => route.auth === "api-key",
);

const evaluationHandler = {
  async fetch(request, env, ctx): Promise<Response> {
    const identity = delegatedIdentityFor(request, evaluationDelegatedRoutes);
    if (!identity) return notDelegatedResponse(request);
    return handleRequest(request, env, ctx, { kind: "evaluation", identity });
  },
} satisfies ExportedHandler<ControlPlaneApiEnv>;

/** Binding-only entrypoint for API-Key Convex routes surfaced by Evaluation. */
export class EvaluationEntrypoint extends WorkerEntrypoint<ControlPlaneApiEnv> {
  override async fetch(request: Request): Promise<Response> {
    return wrapWorkerHandler(evaluationHandler, { surface: "control-plane-api" }).fetch(
      request as Parameters<typeof evaluationHandler.fetch>[0],
      this.env,
      this.ctx,
    );
  }

  loadConvexExposureVerificationConfigs(input: ConvexExposureVerificationBatchRequest) {
    return loadConvexExposureVerificationConfigsFromEnv(this.env, input);
  }

  loadConvexExposureVerificationConfig(input: ConvexExposureVerificationRequest) {
    return loadConvexExposureVerificationConfigFromEnv(this.env, input);
  }

  loadCloudflareExposureVerificationConfigs(input: ConvexExposureVerificationBatchRequest) {
    return loadCloudflareExposureVerificationConfigsFromEnv(this.env, input);
  }

  loadCloudflareExposureVerificationConfig(input: ConvexExposureVerificationRequest) {
    return loadCloudflareExposureVerificationConfigFromEnv(this.env, input);
  }

  resetCompromisedAppIdentity(appId: string, resetId: string): Promise<string> {
    return resetCompromisedAppIdentityFromEnv(this.env, appId, resetId);
  }
}

type AuthMode = PanelProtocol | "mcp";

function bindingHandler(authMode: Exclude<AuthMode, "none">) {
  return {
    async fetch(request, env, ctx): Promise<Response> {
      if (authMode !== "mcp" && !parseControlPanelBindingOperation(request)) {
        return new Response("not found", { status: 404 });
      }
      return handleRequest(request, env, ctx, authMode);
    },
  } satisfies ExportedHandler<ControlPlaneApiEnv>;
}

type BindingAuthority = { kind: "evaluation"; identity: DelegatedIdentity };
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: This is the single Worker door switch and keeps each binding authority visible.
async function handleRequest(
  request: Request,
  env: ControlPlaneApiEnv,
  ctx: ExecutionContext,
  authMode: AuthMode | BindingAuthority = "none",
): Promise<Response> {
  const url = new URL(request.url);

  const liveUpdateTestControl = await handleLiveUpdateTestControl(request, env, url);
  if (liveUpdateTestControl) return liveUpdateTestControl;

  const controlPlaneAudience = env.CONTROL_PLANE_ORIGIN ?? url.origin;
  const jwksUri = authJwksUri(env);
  const verifier = makeCachedJwksVerifier({
    jwksUri,
    controlPlaneAudience,
  });

  const panelProtocol: PanelProtocol =
    typeof authMode === "object" || authMode === "mcp" ? "none" : authMode;
  const baseRepo = createRepository(env.DB, integrationDeliveryWake(env, ctx));
  // Signed Panel GETs perform a live authorization read in the resolver and
  // repeat the same fail-closed check in the handler. Reusing only identical
  // request-local identity reads preserves both checks while collapsing their
  // sequential D1 batches. Mutations keep the uncached repository.
  const repo = repositoryForPanelRequest(baseRepo, panelProtocol, request.method);
  const membershipAccess = makeTokenMembershipAccess(repo);
  const panelAuthResolver = makeControlPlaneAuthResolver(
    {
      verifier,
      sessions: makeSessionStore(env.SESSION_STORE),
      membershipAccess,
    },
    controlPanelAuthOptions(env, repo, panelProtocol),
  );
  const resolvePersonalAccessToken = makePersonalAccessTokenAuthorityResolver({
    repo,
    membershipAccess,
    nowMs: Date.now,
  });
  const publicAuthResolver = withPersonalAccessTokenBearer({
    fallback: panelAuthResolver,
    store: env.SESSION_STORE,
    resolve: resolvePersonalAccessToken,
    rateLimiter: rateLimiterForTarget(
      env.SPLITCH_PLATFORM_TARGET,
      env.CONTROL_PLANE_ACTOR_RATE_LIMITER,
    ),
  });
  const doorAuthResolver =
    typeof authMode === "object"
      ? delegatedAuthResolver(authMode.identity)
      : authMode === "mcp"
        ? withBearerMembershipCheck(
            makeMcpDelegationAuthResolver({
              surface: "control-plane-api",
              secret: requiredMcpDelegationSecret(env.MCP_CONTROL_PLANE_DELEGATION_SECRET),
              resolveLiveScopes: (userId) => resolveMcpMembershipScopes(membershipAccess, userId),
              resolvePersonalAccessToken,
              replayGuard: makeDurableMcpDelegationReplayGuard(
                requiredMcpReplayBinding(env.MCP_DELEGATION_REPLAY),
              ),
            }),
            membershipAccess,
          )
        : authMode === "none"
          ? publicAuthResolver
          : panelAuthResolver;
  const rawAuthResolver = withAppDeletionResume(doorAuthResolver, repo);
  const authResolver: typeof rawAuthResolver = (authRequest) =>
    createPerformanceSpanRecorder(env).record(
      { name: "Control Plane authorization", op: "auth" },
      async (span) => {
        const result = await rawAuthResolver(authRequest);
        span.setAttribute("auth.result", result.ok ? "ok" : result.reason);
        return result;
      },
    );
  const panelResponse = await handleSignedControlPanelRequest(
    request,
    env,
    panelProtocol,
    authResolver,
    repo,
  );
  if (panelResponse) return panelResponse;
  // When authMode === "mcp", this same app mounts every Control Plane route under the MCP
  // resolver; operationId, method, target, and bodySha256 credential pins confine each call.
  return handleControlPlaneAppRequest({
    request,
    env,
    ctx,
    authResolver,
    repo,
    door: authMode === "none" ? "public" : "binding",
    delegated: typeof authMode === "object",
  });
}

export {
  ConfigStoreDurableObject,
  CredentialCacheWriterDurableObject,
  IntegrationDeliveryDurableObject,
  McpDelegationReplayDurableObject,
  PanelDelegationReplayDurableObject,
};
