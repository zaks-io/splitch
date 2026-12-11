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
import { responseBody } from "./evaluate-response";
import { errorResponse } from "./evaluation-error-response";
import { evaluationRouteInput } from "./evaluation-route-input";
import type { EvaluationUsageScope } from "./evaluation-usage";
import type { RecordEvaluationUsage } from "./evaluation-usage-counter";
import type { ExposureIngestSink } from "./exposure-redemption";
import { commitFirstTouch, writeLegacyExposure } from "./first-touch-evaluation";
import { CapturingProvider } from "./provider/capturing-provider";
import { reasonForResolution } from "./resolution-reason";

interface EvaluateRouteDeps extends EvaluatePathDeps {
  readonly firstExposure?: FirstExposureCoordinator;
  readonly exposureAssembly: ExposureAssemblyDeps;
  readonly exposureIngestSink: ExposureIngestSink;
  readonly recordUsage: RecordEvaluationUsage;
  readonly spans?: PerformanceSpanRecorder;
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

  return completeEvaluation(
    {
      output: { ...output, result: output.result },
      flag: provider.flag,
      scope: evaluated.scope,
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
    request: Request;
    requestId: string;
  },
  deps: EvaluateRouteDeps,
  admission: AppIdentityAdmission,
): Promise<Response> {
  const { output, flag, scope, request, requestId } = evaluation;
  const candidate = responseBody(flag, output.result);
  if (!candidate.ok) return renderError(candidate.error, { requestId });

  const firstTouch = await commitFirstTouch(
    output,
    request.headers.get("idempotency-key"),
    admission,
    deps,
  );
  if (!firstTouch.ok) return renderError(firstTouch.error, { requestId });
  const body =
    firstTouch.result === output.result ? candidate : responseBody(flag, firstTouch.result);
  if (!body.ok) return renderError(body.error, { requestId });
  const legacyExposure = await writeLegacyExposure(output.exposures, deps, admission);
  if (legacyExposure !== null) return renderError(legacyExposure, { requestId });
  const stale = await appIdentityAdmissionValidationError(admission);
  if (stale !== null) return renderError(stale, { requestId });

  const legacy = await writeLegacyAssignment(output.result, output.exposures, deps, admission);
  if (legacy !== null) return renderError(legacy, { requestId });
  const response = variantResponse(body, firstTouch.result);
  deps.recordUsage(scope, admission, request, {
    flagKey: flag.flagKey,
    evaluationCount: 1,
    isBatch: false,
    hasExposure: firstTouch.result.exposure !== null,
  });
  return response;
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
