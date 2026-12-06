import {
  guardrailBreached,
  type RunAttentionReading,
  type RunAttentionSummary,
  type RunAttentionUnavailableReason,
  type StatsOutput,
  srmFiring,
} from "@splitch/contracts";
import { lockedFamilyMembers, StatsEngine } from "@splitch/stats";
import { readResultsComputationFromTinybird } from "./results";
import { isZodError } from "./results-error-response";
import {
  AnalysisIsolationError,
  AnalysisProvenanceError,
  ResultsForbiddenError,
  ResultsInputError,
  ResultsInsufficientDataError,
  ResultsNotFoundError,
} from "./results-errors";
import type { ResultsScope } from "./results-scope";
import type { RunAttentionEvidence } from "./run-attention-evidence";
import { TinybirdReadError, type TinybirdReadTransport } from "./tinybird";

// Keep the Overview's existing threshold for multiple-assignment quarantine.
const MULTIPLE_ASSIGNMENT_RATE_THRESHOLD = 0.01;

export function summarizeRunAttention(
  stats: StatsOutput,
  run: { horizon: string; sampleSizeLocked: number | null },
): RunAttentionSummary {
  const enrolled = Object.values(stats.health.deduped_counts).reduce(
    (total, count) => total + count,
    0,
  );
  return {
    state: "ready",
    srm: srmFiring(stats),
    guardrail: guardrailBreached(stats),
    multipleAssignment: stats.health.multiple_rate >= MULTIPLE_ASSIGNMENT_RATE_THRESHOLD,
    significanceReached: lockedFamilyMembers(stats).some(({ result }) => result.is_significant),
    horizonReached:
      run.horizon === "fixed" && run.sampleSizeLocked !== null && enrolled >= run.sampleSizeLocked,
  };
}

export async function computeRunAttention(
  tinybird: TinybirdReadTransport,
  scope: ResultsScope,
  readAt: number,
  expected: RunAttentionEvidence,
): Promise<{ summary: RunAttentionReading; expiresAt: number | null }> {
  let expiresAt: number | null = null;
  try {
    const { statsInput } = await readResultsComputationFromTinybird(tinybird, scope, {
      readAt,
      onEvidence: (configHash, analysisVersion, dataWatermark) => {
        const cutoff = dataWatermark ? Date.parse(dataWatermark) : null;
        const expectedCutoff = expected.dataWatermark ? Date.parse(expected.dataWatermark) : null;
        if (
          configHash !== expected.configHash ||
          analysisVersion !== expected.analysisVersion ||
          cutoff !== expectedCutoff
        ) {
          throw new RunAttentionEvidenceMovedError();
        }
      },
      onOutcomeExpiry: (deadline) => {
        expiresAt = deadline;
      },
    });
    const stats = await StatsEngine.analyze(statsInput).catch((cause: unknown) => {
      throw new ResultsInputError(
        cause instanceof Error ? cause.message : "Stats Engine refused the Run inputs",
      );
    });
    return {
      summary: summarizeRunAttention(stats, {
        horizon: statsInput.horizon,
        sampleSizeLocked: statsInput.sample_size_locked ?? null,
      }),
      expiresAt,
    };
  } catch (cause) {
    if (cause instanceof ResultsInsufficientDataError) {
      return { summary: { state: "no_data" }, expiresAt };
    }
    const reason = refreshFailure(cause, expiresAt);
    console.warn("Run attention refresh refused", {
      appId: scope.appId,
      runId: scope.runId,
      reason,
      error: cause instanceof Error ? cause.name : "unknown",
    });
    return { summary: unavailableRunAttention(reason), expiresAt };
  }
}

class RunAttentionEvidenceMovedError extends Error {}

function refreshFailure(cause: unknown, expiresAt: number | null): RunAttentionUnavailableReason {
  if (cause instanceof RunAttentionEvidenceMovedError || cause instanceof ResultsNotFoundError)
    return "stale";
  if (
    cause instanceof AnalysisProvenanceError ||
    cause instanceof AnalysisIsolationError ||
    cause instanceof ResultsForbiddenError
  )
    return "analysis_provenance";
  if (expiresAt !== null && expiresAt <= Date.now()) return "outcome_history_expired";
  if (cause instanceof TinybirdReadError && cause.invalidQuery) return "invalid_analysis_inputs";
  if (cause instanceof ResultsInputError || isZodError(cause)) return "invalid_analysis_inputs";
  return "analysis_unavailable";
}

export function unavailableRunAttention(
  reason: RunAttentionUnavailableReason,
): Extract<RunAttentionReading, { state: "unavailable" }> {
  return {
    state: "unavailable",
    reason,
    retryable: reason === "missing" || reason === "stale" || reason === "analysis_unavailable",
  };
}
