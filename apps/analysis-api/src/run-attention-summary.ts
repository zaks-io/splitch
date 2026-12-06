import {
  guardrailBreached,
  type RunAttentionSummary,
  type StatsOutput,
  srmFiring,
} from "@splitch/contracts";
import { lockedFamilyMembers, StatsEngine } from "@splitch/stats";
import { readResultsComputationFromTinybird } from "./results";
import { ResultsInputError, ResultsInsufficientDataError } from "./results-errors";
import type { ResultsScope } from "./results-scope";
import type { RunAttentionEvidence } from "./run-attention-evidence";
import type { TinybirdReadTransport } from "./tinybird";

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
): Promise<{ summary: RunAttentionSummary; expiresAt: number | null }> {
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
          throw new ResultsInputError("Run evidence moved before the attention computation");
        }
      },
      onOutcomeExpiry: (deadline) => {
        expiresAt = deadline;
      },
    });
    const stats = await StatsEngine.analyze(statsInput);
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
    throw cause;
  }
}
