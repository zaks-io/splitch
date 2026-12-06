import type { PerformanceSpanRecorder } from "@splitch/observability/performance-spans";
import type { AuthResolver, RateLimiter, RegistrarDeps } from "@splitch/worker-runtime";
import { createRegistrar } from "@splitch/worker-runtime";
import { Hono } from "hono";
import type { AssignmentStore } from "./assignment/assignment-store";
import {
  type EntityAssignmentPrivacyHandlerDeps,
  makeEntityAssignmentPrivacyDeleteHandler,
  makeEntityAssignmentPrivacyExportHandler,
} from "./assignment/entity-assignment-privacy-handler";
import type { FirstExposureCoordinator } from "./assignment/first-exposure";
import type { HoldoverWriteCoordinator } from "./assignment/holdover-write-outbox";
import { DirectHoldoverWriteCoordinator } from "./assignment/holdover-write-outbox";
import {
  type HoldoverWriteOutboxCleanupDeps,
  makeHoldoverWriteOutboxCleanupHandler,
} from "./assignment/holdover-write-outbox-cleanup";
import { makeCachedEvaluationTelemetryHandler } from "./cached-evaluation-telemetry";
import {
  type ConvexExposureConfigurationResolver,
  makeConvexExposuresHandler,
} from "./convex-exposures";
import { makeApiKeyOnlyAuthResolver, makeClientKeyOnlyAuthResolver } from "./data-plane-auth";
import { type DelegationBindings, mountDelegatedRoutes } from "./delegated-routes";
import { makeEvaluateHandler } from "./evaluate";
import type { EvaluatePathDeps } from "./evaluate/evaluate-path";
import type { ExposureAssemblyDeps } from "./evaluate/exposure-assembly";
import type { MintExposureTicketDeps } from "./evaluate/exposure-ticket";
import { makeEvaluateAllHandler } from "./evaluate-all";
import type { EvaluationCommitSink } from "./evaluation-commit-sink";
import type { EvaluationUsageSink } from "./evaluation-usage-sink";
import type { ExposureIngestSink } from "./exposure-redemption";
import type { ExposureRedemptionClaimStore } from "./exposure-redemption-claim-core";
import { makeExposuresHandler } from "./exposures";
import { makeOfrepEvaluateBulkHandler } from "./ofrep/bulk";
import { makeOfrepEvaluateHandler } from "./ofrep/single";
import { makePeekHandler } from "./peek";
import { evaluationRoute } from "./routes";
import { makeTestEvaluationHandler } from "./test-evaluation";
import { makeVerifyHandler } from "./verify";

/**
 * Which door of this Worker the app instance is serving.
 *
 * `edge.splitch.dev` must not mount a route whose public address is
 * `api.splitch.dev`. That route holds a control-plane token and arrives here over
 * the Control Plane's binding after it has been authorized; answering it on the
 * public hostname too would be a second live address for the same operation, one
 * the clients are told about and one they are not (ADR-0046).
 *
 * `binding` is the trusted side: the Worker on the other end already picked the
 * operation and authorized the caller, so it mounts everything this Worker
 * executes.
 */
export type EvaluationDoor = "public" | "binding";

export interface AppDeps extends EvaluatePathDeps {
  assignmentStore: AssignmentStore;
  firstExposure?: FirstExposureCoordinator;
  door: EvaluationDoor;
  authResolver: AuthResolver;
  dataPlaneAuthResolver: AuthResolver;
  exposureAssembly: ExposureAssemblyDeps;
  exposureTicket: MintExposureTicketDeps & { previousTicketKey?: string };
  exposureIngestSink: ExposureIngestSink;
  exposureRedemptionClaims: ExposureRedemptionClaimStore;
  /** Completes or durably owns Assignment Store holdover writes after redemption. */
  holdoverWrite?: HoldoverWriteCoordinator;
  /** Binding-door App/Entity deletion consumer for the holdover-write outbox. */
  holdoverWriteOutboxCleanup?: HoldoverWriteOutboxCleanupDeps;
  /** Binding-door multi-epoch Assignment export/delete for Entity privacy. */
  entityAssignmentPrivacy?: EntityAssignmentPrivacyHandlerDeps;
  evaluationCommitSink: EvaluationCommitSink;
  evaluationUsageSink: EvaluationUsageSink;
  rateLimiter: RateLimiter;
  delegationBindings?: DelegationBindings;
  defaultHeaders?: Record<string, string>;
  observability?: RegistrarDeps["observability"];
  spans?: PerformanceSpanRecorder;
  /** `ctx.waitUntil` seam for the fire-and-forget Assignment Store write on evaluate. */
  waitUntil?: (promise: Promise<unknown>) => void;
  convexConfigurationResolver?: ConvexExposureConfigurationResolver;
  cloudflareConfigurationResolver?: ConvexExposureConfigurationResolver;
}

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();
  app.use("*", async (context, next) => {
    if (context.req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: evaluationCorsHeaders() });
    }
    await next();
    context.res = new Response(context.res.body, context.res);
    for (const [name, value] of evaluationCorsHeaders()) {
      context.res.headers.set(name, value);
    }
    return context.res;
  });
  const registrar = createRegistrar({
    authResolvers: {
      "control-plane-token": deps.authResolver,
      "client-key": makeClientKeyOnlyAuthResolver(deps.dataPlaneAuthResolver),
      "api-key": makeApiKeyOnlyAuthResolver(deps.dataPlaneAuthResolver),
      "data-plane-key": deps.dataPlaneAuthResolver,
      "internal-worker": deps.authResolver,
    },
    rateLimiter: deps.rateLimiter,
    defaultHeaders: deps.defaultHeaders,
    observability: deps.observability,
  });

  mountDelegatedRoutes(app, registrar, deps.delegationBindings ?? {});

  registrar.mount(app, evaluationRoute("sdk_evaluate"), makeEvaluateHandler(deps));
  registrar.mount(
    app,
    evaluationRoute("sdk_cached_evaluation_telemetry"),
    makeCachedEvaluationTelemetryHandler(deps),
  );
  registrar.mount(
    app,
    evaluationRoute("cloudflare_exposures_create"),
    makeConvexExposuresHandler({
      ...deps,
      convexConfigurationResolver: undefined,
      configurationResolver: deps.cloudflareConfigurationResolver,
      integrationKind: "cloudflare",
      holdoverWrite:
        deps.holdoverWrite ?? new DirectHoldoverWriteCoordinator(deps.assignmentStore, deps.logger),
      saltStore: deps.exposureAssembly.saltStore,
    }),
  );
  registrar.mount(app, evaluationRoute("sdk_peek"), makePeekHandler(deps));
  registrar.mount(app, evaluationRoute("sdk_verify"), makeVerifyHandler(deps));
  registrar.mount(app, evaluationRoute("sdk_evaluate_all"), makeEvaluateAllHandler(deps));
  registrar.mount(app, evaluationRoute("ofrep_evaluate"), makeOfrepEvaluateHandler(deps));
  registrar.mount(app, evaluationRoute("ofrep_evaluate_bulk"), makeOfrepEvaluateBulkHandler(deps));
  registrar.mount(
    app,
    evaluationRoute("convex_exposures_create"),
    makeConvexExposuresHandler({
      ...deps,
      convexConfigurationResolver: deps.convexConfigurationResolver,
      holdoverWrite:
        deps.holdoverWrite ?? new DirectHoldoverWriteCoordinator(deps.assignmentStore, deps.logger),
      saltStore: deps.exposureAssembly.saltStore,
    }),
  );
  registrar.mount(
    app,
    evaluationRoute("sdk_exposures"),
    makeExposuresHandler({
      firstExposure: deps.firstExposure,
      holdoverWrite:
        deps.holdoverWrite ?? new DirectHoldoverWriteCoordinator(deps.assignmentStore, deps.logger),
      exposureIngestSink: deps.exposureIngestSink,
      exposureRedemptionClaims: deps.exposureRedemptionClaims,
      exposureTicket: deps.exposureTicket,
      sourceId: deps.exposureAssembly.sourceId,
      logger: deps.logger,
    }),
  );
  if (deps.door === "binding") {
    registrar.mount(app, evaluationRoute("flags_test_eval"), makeTestEvaluationHandler(deps));
    if (deps.holdoverWriteOutboxCleanup) {
      registrar.mount(
        app,
        evaluationRoute("holdover_write_outbox_delete"),
        makeHoldoverWriteOutboxCleanupHandler(deps.holdoverWriteOutboxCleanup),
      );
    }
    if (deps.entityAssignmentPrivacy) {
      registrar.mount(
        app,
        evaluationRoute("entity_assignment_privacy_export"),
        makeEntityAssignmentPrivacyExportHandler(deps.entityAssignmentPrivacy),
      );
      registrar.mount(
        app,
        evaluationRoute("entity_assignment_privacy_delete"),
        makeEntityAssignmentPrivacyDeleteHandler(deps.entityAssignmentPrivacy),
      );
    }
  }
  return app;
}

function evaluationCorsHeaders(): Headers {
  return new Headers({
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers":
      "authorization, content-type, idempotency-key, if-none-match, x-api-key, x-splitch-sdk-runtime",
    "access-control-expose-headers": "etag, x-request-id, x-reason, x-run-id, x-variant-name",
  });
}
