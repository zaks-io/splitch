import { DedupeExposureRowSchema } from "@splitch/contracts";
import { ResultsInputError } from "./results-errors";

const OUTCOME_RETENTION_MS = 90 * 24 * 60 * 60 * 1_000;

/** Tinybird expires outcomes at second precision. Sticky Exposure membership outlives them. */
export function outcomeHistoryExpiry(input: {
  exposures: readonly Record<string, unknown>[];
  hasAnalyzedMetrics: boolean;
  activationGated: boolean;
}): number | null {
  if (!input.hasAnalyzedMetrics && !input.activationGated) return null;
  let oldest = Infinity;
  for (const raw of input.exposures) {
    const row = DedupeExposureRowSchema.parse(raw);
    if (row.variant !== "__multiple__")
      oldest = Math.min(oldest, Date.parse(row.first_exposure_ts));
  }
  return oldest === Infinity ? null : Math.floor(oldest / 1_000) * 1_000 + OUTCOME_RETENTION_MS;
}

export function assertOutcomeHistoryRetained(expiresAt: number | null, now: number): void {
  if (expiresAt !== null && now >= expiresAt) {
    throw new ResultsInputError(
      "Outcome history cannot cover the selected Exposure population: Metric Events and " +
        "Activations expire after 90 days. This Run cannot be reanalyzed from retained facts; " +
        "a pinned data watermark does not recover expired outcomes.",
    );
  }
}
