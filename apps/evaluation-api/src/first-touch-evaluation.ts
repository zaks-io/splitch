import { type ErrorResponse, evaluationExposureId } from "@splitch/contracts";
import { serializeFault } from "@splitch/observability/worker";
import {
  type AppIdentityAdmission,
  appIdentityAdmissionValidationError,
} from "./app-identity-traffic";
import type { FirstExposureCoordinator } from "./assignment/first-exposure";
import type { EvaluateAccessorResult } from "./evaluate/accessor-paths";
import type { EvaluateResult } from "./evaluate/evaluate-path";
import type { AssembledExposure } from "./evaluate/exposure-assembly";
import { errorResponse } from "./evaluation-error-response";
import { type ExposureIngestSink, ExposureIngestSinkError } from "./exposure-redemption";

type Resolution = Exclude<EvaluateResult, { kind: "error" }>;

export async function commitFirstTouch(
  output: EvaluateAccessorResult & { result: Resolution },
  evaluationId: string | null,
  admission: AppIdentityAdmission,
  deps: {
    firstExposure?: FirstExposureCoordinator;
    logger?: { error(message: string, detail: unknown): void };
  },
): Promise<{ ok: true; result: Resolution } | { ok: false; error: ErrorResponse }> {
  const exposure = output.exposures[0];
  if (deps.firstExposure === undefined || exposure === undefined) {
    return { ok: true, result: output.result };
  }
  const stale = await appIdentityAdmissionValidationError(admission);
  if (stale !== null) return { ok: false, error: stale };
  try {
    const requestIdentity = evaluationId ?? exposure.eventId;
    const flagKey = output.result.exposure?.flagKey;
    if (flagKey === undefined) throw new Error("First-touch Exposure requires a Flag Key");
    const eventId = await evaluationExposureId({
      appId: exposure.appId,
      environmentId: exposure.environmentId,
      identityVersion: admission.identityVersion,
      requestIdentity: JSON.stringify([
        requestIdentity,
        exposure.idType,
        exposure.targetingKeyHash,
      ]),
      flagKey,
    });
    const commit = await deps.firstExposure.commit({
      delivery: {
        evaluationId: requestIdentity,
        exposure: { ...exposure, eventId, dedupKey: `sha256:${eventId}` },
        queueSourceAt: exposure.exposureAt,
      },
      sourceCreatedAtMs: Date.parse(exposure.exposureAt),
    });
    if (commit.status === "suppressed") return assignmentUnavailable();
    const { runId, variant } = commit.assignment;
    if (
      commit.status === "committed" &&
      runId === output.result.liveRunId &&
      variant === output.result.variant
    ) {
      return { ok: true, result: output.result };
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
    };
  } catch (cause) {
    deps.logger?.error("first_touch_evaluation_failed", { fault: serializeFault(cause) });
    return assignmentUnavailable();
  }
}

function assignmentUnavailable(): { ok: false; error: ErrorResponse } {
  return {
    ok: false,
    error: errorResponse("SERVICE_UNAVAILABLE", "Assignment commit is temporarily unavailable"),
  };
}

export async function writeLegacyExposure(
  exposures: readonly AssembledExposure[],
  deps: {
    firstExposure?: FirstExposureCoordinator;
    exposureIngestSink: ExposureIngestSink;
    logger?: { error(message: string, detail: unknown): void };
  },
  admission: AppIdentityAdmission,
): Promise<ErrorResponse | null> {
  if (deps.firstExposure !== undefined || exposures.length === 0) return null;
  const stale = await appIdentityAdmissionValidationError(admission);
  if (stale !== null) return stale;
  try {
    for (const exposure of exposures) await deps.exposureIngestSink.write(exposure);
    return null;
  } catch (cause) {
    if (!(cause instanceof ExposureIngestSinkError)) throw cause;
    deps.logger?.error("evaluation_exposure_ingest_failed", { status: cause.status });
    return errorResponse("SERVICE_UNAVAILABLE", "Exposure ingest is unavailable");
  }
}
