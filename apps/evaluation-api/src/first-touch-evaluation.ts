import type { ErrorResponse } from "@splitch/contracts";
import {
  type AppIdentityAdmission,
  appIdentityAdmissionValidationError,
} from "./app-identity-traffic";
import type { FirstExposureCoordinator } from "./assignment/first-exposure";
import type { EvaluateAccessorResult } from "./evaluate/accessor-paths";
import type { EvaluateResult } from "./evaluate/evaluate-path";
import { errorResponse } from "./evaluation-error-response";
import type { EvaluationUsageScope } from "./evaluation-usage";
import type { EvaluationUsageEvent } from "./evaluation-usage-sink";

type Resolution = Exclude<EvaluateResult, { kind: "error" }>;

export function singleEvaluationUsage(
  scope: EvaluationUsageScope,
  admission: AppIdentityAdmission,
  dimensions: { idempotencyKey: string; flagKey: string; sdkRuntime: string },
  hasExposure: boolean,
): EvaluationUsageEvent {
  return {
    ...scope,
    ...dimensions,
    identityVersion: admission.identityVersion,
    evaluationCount: 1,
    isBatch: false,
    isCached: false,
    hasExposure,
  };
}

export async function commitFirstTouch(
  output: EvaluateAccessorResult & { result: Resolution },
  usage: EvaluationUsageEvent,
  admission: AppIdentityAdmission,
  deps: {
    firstExposure?: FirstExposureCoordinator;
    logger?: { error(message: string, detail: unknown): void };
  },
): Promise<
  { ok: true; result: Resolution; usageCommitted: boolean } | { ok: false; error: ErrorResponse }
> {
  const exposure = output.exposures[0];
  if (deps.firstExposure === undefined || exposure === undefined) {
    return { ok: true, result: output.result, usageCommitted: false };
  }
  const stale = await appIdentityAdmissionValidationError(admission);
  if (stale !== null) return { ok: false, error: stale };
  try {
    const commit = await deps.firstExposure.commit({
      delivery: { usage, exposure },
      sourceCreatedAtMs: Date.parse(exposure.exposureAt),
    });
    if (commit.status === "suppressed") return assignmentUnavailable();
    const { runId, variant } = commit.assignment;
    const usageCommitted = commit.status === "committed";
    if (usageCommitted && runId === output.result.liveRunId && variant === output.result.variant) {
      return { ok: true, result: output.result, usageCommitted };
    }
    return {
      ok: true,
      result: {
        kind: "holdover_replay",
        variant,
        reason: { type: "holdover_replay", priorRunId: runId },
        isHoldover: true,
        priorRunId: runId,
        liveRunId: null,
        exposure: null,
      },
      usageCommitted,
    };
  } catch (cause) {
    deps.logger?.error("first_touch_evaluation_failed", { cause });
    return assignmentUnavailable();
  }
}

function assignmentUnavailable(): { ok: false; error: ErrorResponse } {
  return {
    ok: false,
    error: errorResponse("SERVICE_UNAVAILABLE", "Assignment commit is temporarily unavailable"),
  };
}
