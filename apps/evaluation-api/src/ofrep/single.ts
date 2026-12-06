import { type ErrorResponse, OfrepEvaluationSuccessSchema } from "@splitch/contracts";
import { type HandlerArgs, renderError } from "@splitch/worker-runtime";
import {
  type AppIdentityAdmission,
  admittedAssignmentStore,
  appIdentityAdmissionValidationError,
  tryAdmitAppIdentity,
} from "../app-identity-traffic";
import type { FirstExposureCoordinator } from "../assignment/first-exposure";
import { evaluate } from "../evaluate/accessor-paths";
import type { EvaluatePathDeps, EvaluatePathInput } from "../evaluate/evaluate-path-types";
import type { AssembledExposure, ExposureAssemblyDeps } from "../evaluate/exposure-assembly";
import { resolutionEntry } from "../evaluate-all-entry";
import { sdkRuntime } from "../evaluate-response";
import type { EvaluationCommitSink } from "../evaluation-commit-sink";
import { EvaluationCommitSinkError } from "../evaluation-commit-sink";
import { errorResponse } from "../evaluation-error-response";
import type { EvaluationUsageScope } from "../evaluation-usage";
import type { EvaluationUsageEvent } from "../evaluation-usage-sink";
import { commitFirstTouch, singleEvaluationUsage } from "../first-touch-evaluation";
import { CapturingProvider } from "../provider/capturing-provider";
import { parseOfrepContext } from "./context";
import { ofrepFlagNotFound, ofrepRequestFailure, ofrepServerError } from "./errors";
import { mapEvaluateAllEntry } from "./map-flag";
import { billingIdempotencyKey, ofrepCredentialScope } from "./scope";

interface OfrepSingleDeps extends EvaluatePathDeps {
  readonly firstExposure?: FirstExposureCoordinator;
  readonly exposureAssembly: ExposureAssemblyDeps;
  readonly evaluationCommitSink: EvaluationCommitSink;
}

export function makeOfrepEvaluateHandler(deps: OfrepSingleDeps) {
  return async ({
    input,
    principal,
    requestId,
    request,
  }: HandlerArgs<unknown>): Promise<Response> => {
    const key = ofrepFlagKey(input);
    const parsed = parseOfrepContext(record(input).body);
    if (!parsed.ok) return ofrepRequestFailure(parsed.errorCode, parsed.errorDetails, key);
    const scope = ofrepCredentialScope(principal);
    if (!scope.ok) return renderError(scope.error, { requestId });
    const admitted = await tryAdmitAppIdentity(deps.exposureAssembly.saltStore, scope.value.appId);
    if (!admitted.ok) return renderError(admitted.error, { requestId });
    const requestDeps = admittedDeps(deps, admitted.admission);
    return completeOfrepEvaluate(
      key,
      parsed.request,
      scope.value,
      request,
      requestId,
      requestDeps,
      admitted.admission,
    );
  };
}

async function completeOfrepEvaluate(
  flagKey: string,
  body: EvaluatePathInput["evaluationContext"] & { targetingKey: string; idType: string },
  scope: EvaluationUsageScope,
  request: Request,
  requestId: string,
  deps: OfrepSingleDeps,
  admission: AppIdentityAdmission,
): Promise<Response> {
  const provider = new CapturingProvider(deps.provider);
  const output = await evaluate(
    {
      appId: scope.appId,
      environmentId: scope.environmentId,
      flagKey,
      evaluationContext: {
        targetingKey: body.targetingKey,
        idType: body.idType,
        attributes: body.attributes ?? {},
      },
    },
    { ...deps, provider },
    deps.exposureAssembly,
  );
  if (output.result.kind === "error" && output.result.errorCode === "FLAG_NOT_FOUND") {
    return ofrepFlagNotFound(flagKey);
  }
  if (output.result.kind === "error" && output.result.errorCode === "SERVICE_UNAVAILABLE") {
    return renderError(errorResponse("SERVICE_UNAVAILABLE", output.result.errorMessage), {
      requestId,
    });
  }
  if (provider.flag === null) {
    return ofrepServerError("flag config was not resolved");
  }
  if (output.result.kind === "error") {
    const mapped = mapResolvedEntry(flagKey, output.result, provider.flag);
    return mapped.ok ? ofrepServerError("evaluation failed") : mapped.response;
  }
  return completeOfrepResponse(
    {
      output: { ...output, result: output.result },
      flag: provider.flag,
      scope,
      request,
      requestId,
    },
    deps,
    admission,
  );
}

async function completeOfrepResponse(
  evaluation: {
    output: Parameters<typeof commitFirstTouch>[0];
    flag: NonNullable<CapturingProvider["flag"]>;
    scope: EvaluationUsageScope;
    request: Request;
    requestId: string;
  },
  deps: OfrepSingleDeps,
  admission: AppIdentityAdmission,
): Promise<Response> {
  const { output, flag, scope, request, requestId } = evaluation;
  const flagKey = flag.flagKey;
  const candidate = mapResolvedEntry(flagKey, output.result, flag);
  if (!candidate.ok) return candidate.response;

  const usage = singleEvaluationUsage(
    scope,
    admission,
    { idempotencyKey: billingIdempotencyKey(request), flagKey, sdkRuntime: sdkRuntime(request) },
    output.exposures.length > 0,
  );
  const firstTouch = await commitFirstTouch(output, usage.idempotencyKey, admission, deps);
  if (!firstTouch.ok) return renderError(firstTouch.error, { requestId });
  const mapped =
    firstTouch.result === output.result
      ? candidate
      : mapResolvedEntry(flagKey, firstTouch.result, flag);
  if (!mapped.ok) return mapped.response;

  const exposures = deps.firstExposure === undefined ? output.exposures : [];
  const commit = await writeSingleUsage(
    exposures,
    { ...usage, hasExposure: firstTouch.result.exposure !== null },
    deps,
    admission,
  );
  if (!commit.ok) return renderError(commit.error, { requestId });
  const stale = await appIdentityAdmissionValidationError(admission);
  if (stale !== null) return renderError(stale, { requestId });
  const legacy = await writeLegacyAssignment(output, exposures, deps);
  if (legacy !== null) return renderError(legacy, { requestId });
  return Response.json(OfrepEvaluationSuccessSchema.parse(mapped.body));
}

async function writeLegacyAssignment(
  output: Awaited<ReturnType<typeof evaluate>>,
  exposures: readonly AssembledExposure[],
  deps: OfrepSingleDeps,
): Promise<ErrorResponse | null> {
  if (deps.firstExposure !== undefined) return null;
  try {
    await writeHoldover(output.result, exposures, deps);
  } catch (cause) {
    deps.logger?.error("ofrep_assignment_store_put_failed", { cause });
    return errorResponse("SERVICE_UNAVAILABLE", "Assignment commit is temporarily unavailable");
  }
  return null;
}

function mapResolvedEntry(
  flagKey: string,
  result: Awaited<ReturnType<typeof evaluate>>["result"],
  flag: NonNullable<CapturingProvider["flag"]>,
):
  | { ok: true; body: ReturnType<typeof mapEvaluateAllEntry> & { reason: string } }
  | { ok: false; response: Response } {
  const entry = resolutionEntry(result, flag);
  // A named Variant absent from the catalog is corrupt config: reject before
  // billing, Exposure, or holdover, matching POST /api/sdk/evaluate.
  if (entry.reason === "ERROR" && entry.errorCode === "INTERNAL_SERVER_ERROR") {
    return { ok: false, response: ofrepServerError("evaluation failed") };
  }
  const mapped = mapEvaluateAllEntry(flagKey, entry);
  if ("errorCode" in mapped) {
    return {
      ok: false,
      response: ofrepRequestFailure(
        mapped.errorCode,
        mapped.errorDetails ?? "flag evaluation failed",
        flagKey,
      ),
    };
  }
  return { ok: true, body: mapped };
}

async function writeHoldover(
  result: Awaited<ReturnType<typeof evaluate>>["result"],
  exposures: readonly AssembledExposure[],
  deps: OfrepSingleDeps,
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

async function writeSingleUsage(
  exposures: readonly AssembledExposure[],
  usage: EvaluationUsageEvent,
  deps: OfrepSingleDeps,
  admission: AppIdentityAdmission,
): Promise<{ ok: true } | { ok: false; error: ErrorResponse }> {
  const stale = await appIdentityAdmissionValidationError(admission);
  if (stale !== null) return { ok: false, error: stale };
  try {
    await deps.evaluationCommitSink.write({
      usage,
      exposures,
    });
    return { ok: true };
  } catch (cause) {
    if (!(cause instanceof EvaluationCommitSinkError)) throw cause;
    deps.logger?.error("ofrep_evaluation_commit_sink_failed", { cause });
    return {
      ok: false,
      error: errorResponse("SERVICE_UNAVAILABLE", "Evaluation commit ingest is unavailable"),
    };
  }
}

function admittedDeps(deps: OfrepSingleDeps, admission: AppIdentityAdmission): OfrepSingleDeps {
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

function ofrepFlagKey(input: unknown): string {
  const params = record(record(input).params);
  const key = params.key;
  if (typeof key !== "string" || key.length === 0) {
    throw new Error("evaluation-api: missing OFREP flag key");
  }
  return key;
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("evaluation-api: expected parsed object input");
  }
  return value as Record<string, unknown>;
}
