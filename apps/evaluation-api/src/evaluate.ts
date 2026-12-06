import {
  type DataPlaneEvaluateRequest,
  DataPlaneEvaluateResponseSchema,
  type ErrorResponse,
} from "@splitch/contracts";
import {
  noopPerformanceSpanRecorder,
  type PerformanceSpanRecorder,
} from "@splitch/observability/performance-spans";
import { type HandlerArgs, type Principal, renderError } from "@splitch/worker-runtime";
import {
  type AppIdentityAdmission,
  admittedAssignmentStore,
  appIdentityAdmissionValidationError,
  tryAdmitAppIdentity,
} from "./app-identity-traffic";
import type { FirstExposureCoordinator } from "./assignment/first-exposure";
import { evaluate } from "./evaluate/accessor-paths";
import type { EvaluateResult } from "./evaluate/evaluate-path";
import type { EvaluatePathDeps, EvaluatePathInput } from "./evaluate/evaluate-path-types";
import type { AssembledExposure, ExposureAssemblyDeps } from "./evaluate/exposure-assembly";
import { responseBody, sdkRuntime } from "./evaluate-response";
import type { EvaluationCommitSink } from "./evaluation-commit-sink";
import { EvaluationCommitSinkError } from "./evaluation-commit-sink";
import { errorResponse } from "./evaluation-error-response";
import { evaluationRouteInput } from "./evaluation-route-input";
import type { EvaluationUsageScope } from "./evaluation-usage";
import type { EvaluationUsageEvent } from "./evaluation-usage-sink";
import { commitFirstTouch, singleEvaluationUsage } from "./first-touch-evaluation";
import { CapturingProvider } from "./provider/capturing-provider";
import { reasonForResolution } from "./resolution-reason";

interface EvaluateRouteDeps extends EvaluatePathDeps {
  readonly firstExposure?: FirstExposureCoordinator;
  readonly exposureAssembly: ExposureAssemblyDeps;
  readonly evaluationCommitSink: EvaluationCommitSink;
  readonly spans?: PerformanceSpanRecorder;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}

type CredentialScope = EvaluationUsageScope;

export function makeEvaluateHandler(deps: EvaluateRouteDeps) {
  return async ({
    input,
    principal,
    requestId,
    request,
  }: HandlerArgs<unknown>): Promise<Response> => {
    const parsed = evaluationRouteInput(input);
    const scope = credentialScope(principal);
    if (!scope.ok) return renderError(scope.error, { requestId });

    const assertionError = appAssertionError(parsed.body.appId, scope.value.appId);
    if (assertionError !== null) return renderError(assertionError, { requestId });
    const spans = deps.spans ?? noopPerformanceSpanRecorder;
    const admitted = await spans.record({ name: "Evaluate identity admission", op: "auth" }, () =>
      tryAdmitAppIdentity(deps.exposureAssembly.saltStore, scope.value.appId),
    );
    if (!admitted.ok) return renderError(admitted.error, { requestId });

    const requestDeps = admittedEvaluateDeps(deps, admitted.admission);
    const evaluated = await spans.record({ name: "Evaluate resolution", op: "function" }, () =>
      evaluateWithCapture(parsed.body, scope.value, requestDeps),
    );
    const stale = await appIdentityAdmissionValidationError(admitted.admission);
    if (stale !== null) return renderError(stale, { requestId });
    return evaluateResponse(evaluated, requestDeps, admitted.admission, requestId, request);
  };
}

function credentialScope(
  principal: Principal,
): { ok: true; value: CredentialScope } | { ok: false; error: ErrorResponse } {
  if (principal.orgId === null || principal.appId === null || principal.environmentId === null) {
    return {
      ok: false,
      error: errorResponse("SERVICE_UNAVAILABLE", "credential cache migration is required"),
    };
  }
  return {
    ok: true,
    value: {
      organizationId: principal.orgId,
      appId: principal.appId,
      environmentId: principal.environmentId,
    },
  };
}

function appAssertionError(appId: string | undefined, scopedAppId: string): ErrorResponse | null {
  return appId !== undefined && appId !== scopedAppId
    ? errorResponse("APP_MISMATCH", "Client Key does not belong to appId")
    : null;
}

async function evaluateWithCapture(
  body: DataPlaneEvaluateRequest,
  scope: CredentialScope,
  deps: EvaluateRouteDeps,
) {
  const provider = new CapturingProvider(deps.provider);
  const routeInput: EvaluatePathInput = {
    appId: scope.appId,
    environmentId: scope.environmentId,
    flagKey: body.flagKey,
    evaluationContext: {
      targetingKey: body.targetingKey,
      idType: body.idType,
      attributes: body.attributes,
    },
  };
  const output = await evaluate(routeInput, { ...deps, provider }, deps.exposureAssembly);
  return { output, provider, scope };
}

async function evaluateResponse(
  evaluated: Awaited<ReturnType<typeof evaluateWithCapture>>,
  deps: EvaluateRouteDeps,
  admission: AppIdentityAdmission,
  requestId: string,
  request: Request,
): Promise<Response> {
  const { output, provider } = evaluated;
  if (output.result.kind === "error") {
    return renderError(errorResponse(output.result.errorCode, output.result.errorMessage), {
      requestId,
    });
  }
  if (provider.flag === null) {
    return renderError(errorResponse("INTERNAL_SERVER_ERROR", "flag config was not resolved"), {
      requestId,
    });
  }

  const logicalEvaluationId = request.headers.get("idempotency-key");
  if (logicalEvaluationId === null) {
    return renderError(
      errorResponse("VALIDATION_ERROR", "Idempotency-Key is required for Evaluation usage"),
      { requestId },
    );
  }

  return completeEvaluation(
    {
      output: { ...output, result: output.result },
      flag: provider.flag,
      scope: evaluated.scope,
      idempotencyKey: logicalEvaluationId,
      request,
      requestId,
    },
    deps,
    admission,
  );
}

async function completeEvaluation(
  evaluation: {
    output: Parameters<typeof commitFirstTouch>[0];
    flag: NonNullable<CapturingProvider["flag"]>;
    scope: CredentialScope;
    idempotencyKey: string;
    request: Request;
    requestId: string;
  },
  deps: EvaluateRouteDeps,
  admission: AppIdentityAdmission,
): Promise<Response> {
  const { output, flag, scope, request, requestId } = evaluation;
  const candidate = responseBody(flag, output.result);
  if (!candidate.ok) return renderError(candidate.error, { requestId });

  const usage = singleEvaluationUsage(
    scope,
    admission,
    {
      idempotencyKey: evaluation.idempotencyKey,
      flagKey: flag.flagKey,
      sdkRuntime: sdkRuntime(request),
    },
    output.exposures.length > 0,
  );
  const firstTouch = await commitFirstTouch(output, usage, admission, deps);
  if (!firstTouch.ok) return renderError(firstTouch.error, { requestId });
  const body =
    firstTouch.result === output.result ? candidate : responseBody(flag, firstTouch.result);
  if (!body.ok) return renderError(body.error, { requestId });
  const exposures = deps.firstExposure === undefined ? output.exposures : [];
  if (!firstTouch.usageCommitted) {
    const commit = await writeEvaluationCommit(exposures, usage, deps, admission);
    if (!commit.ok) return renderError(commit.error, { requestId });
  }

  const stale = await appIdentityAdmissionValidationError(admission);
  if (stale !== null) return renderError(stale, { requestId });

  const legacy = await writeLegacyAssignment(output.result, exposures, deps, admission);
  if (legacy !== null) return renderError(legacy, { requestId });
  return variantResponse(body, firstTouch.result);
}

async function writeLegacyAssignment(
  result: EvaluateResult,
  exposures: readonly AssembledExposure[],
  deps: EvaluateRouteDeps,
  admission: AppIdentityAdmission,
): Promise<ErrorResponse | null> {
  if (deps.firstExposure !== undefined) return null;
  try {
    await writeHoldoverAssignment(result, exposures, deps);
  } catch (cause) {
    deps.logger?.error("assignment_store_put_failed", { cause });
    return errorResponse("SERVICE_UNAVAILABLE", "Assignment commit is temporarily unavailable");
  }
  return appIdentityAdmissionValidationError(admission);
}

function variantResponse(
  body: Extract<ReturnType<typeof responseBody>, { ok: true }>,
  result: Exclude<EvaluateResult, { kind: "error" }>,
): Response {
  const response = Response.json(DataPlaneEvaluateResponseSchema.parse(body.value));
  if (result.liveRunId !== null) {
    response.headers.set("x-run-id", result.liveRunId);
  }
  if (body.variantName !== null) {
    // Variant names are user-authored and unconstrained, but header values are
    // ByteStrings: a non-ASCII name would reach the SDK as mojibake, and one
    // containing CR/LF would make `set` throw here -- after the Exposure was
    // already committed, turning a served Evaluation into a 500. Percent-encoding
    // keeps this channel ASCII-safe for every name the contract admits.
    response.headers.set("x-variant-name", encodeURIComponent(body.variantName));
  }
  response.headers.set("x-reason", reasonForResolution(result));
  return response;
}

/**
 * The holdover write (holdover-write-contract.md): every result that fires an
 * Exposure records its first-touch `(run_id, variant)` in the Assignment Store
 * so a Run boundary replays the sticky Variant instead of re-assigning
 * (ADR-0006). The route waits for the durable winner because success cannot be
 * returned while an App identity reset could still reject the Assignment.
 * Holdover replays carry `exposure: null`, so they never re-write.
 */
async function writeHoldoverAssignment(
  result: EvaluateResult,
  exposures: readonly AssembledExposure[],
  deps: EvaluateRouteDeps,
): Promise<void> {
  const exposure = result.kind === "error" ? null : result.exposure;
  if (exposure === null) return;
  const sourceCreatedAtMs = Date.parse(exposures[0]?.exposureAt ?? "");
  if (!Number.isFinite(sourceCreatedAtMs)) {
    throw new Error("Assignment source timestamp is unavailable");
  }
  await deps.assignmentStore.put({
    appId: exposure.appId,
    idType: exposure.idType,
    targetingKey: exposure.targetingKey,
    experimentId: exposure.experimentId,
    runId: exposure.liveRunId,
    sourceCreatedAtMs,
    variant: exposure.variant,
  });
}

async function writeEvaluationCommit(
  exposures: readonly AssembledExposure[],
  usage: EvaluationUsageEvent,
  deps: EvaluateRouteDeps,
  admission: AppIdentityAdmission,
): Promise<{ ok: true } | { ok: false; error: ErrorResponse }> {
  const stale = await appIdentityAdmissionValidationError(admission);
  if (stale !== null) return { ok: false, error: stale };
  try {
    await (deps.spans ?? noopPerformanceSpanRecorder).record(
      { name: "Evaluate commit", op: "http.client" },
      () =>
        deps.evaluationCommitSink.write({
          usage: { ...usage, hasExposure: exposures.length > 0 },
          exposures,
        }),
    );
    return { ok: true };
  } catch (cause) {
    if (!(cause instanceof EvaluationCommitSinkError)) {
      throw cause;
    }
    // Flat, queryable fields: nesting the Error under `cause` reached the log
    // destination as "[object Object]", so the one signal that an Exposure was
    // dropped carried nothing to filter or alert on. No Targeting Key here --
    // the Entity identity never enters a log line.
    deps.logger?.error("evaluation_commit_sink_failed", {
      failure: cause.failure,
      status: cause.status,
      organizationId: usage.organizationId,
      appId: usage.appId,
      environmentId: usage.environmentId,
      flagKey: usage.flagKey,
      exposureCount: exposures.length,
      causeSummary: cause.cause instanceof Error ? cause.cause.message : cause.message,
    });
    return {
      ok: false,
      error: errorResponse("SERVICE_UNAVAILABLE", "Evaluation commit ingest is unavailable"),
    };
  }
}

function admittedEvaluateDeps(
  deps: EvaluateRouteDeps,
  admission: AppIdentityAdmission,
): EvaluateRouteDeps {
  return {
    ...deps,
    assignmentStore: admittedAssignmentStore(
      deps.assignmentStore,
      admission,
      deps.firstExposure !== undefined,
    ),
    exposureAssembly: { ...deps.exposureAssembly, saltStore: admission.saltStore },
  };
}
