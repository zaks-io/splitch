/**
 * Compare Flag counts from successful workload responses with the same isolated
 * App/Environment window in the deduplicated billing rollup.
 */
export function evaluationUsageReport(servedEvaluations, flushedEvaluations) {
  for (const count of [servedEvaluations, flushedEvaluations]) {
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new Error("Evaluation usage report requires non-negative integer counts");
    }
  }
  return {
    servedEvaluations,
    flushedEvaluations,
    unflushedEvaluations: servedEvaluations - flushedEvaluations,
  };
}
