import type {
  OverviewDecisionExperiment,
  OverviewDecisionReason,
  OverviewExperiments,
  OverviewFailingExperiment,
  OverviewFailureReason,
  RunAttentionReading,
  RunAttentionSummary,
} from "@splitch/contracts";

type OverviewExperimentRef = Extract<OverviewExperiments, { status: "ok" }>["noData"][number];

export interface OverviewExperimentReading extends OverviewExperimentRef {
  summary: RunAttentionReading;
}

export interface OverviewClassification {
  needingDecision: OverviewDecisionExperiment[];
  failing: OverviewFailingExperiment[];
  noData: OverviewExperimentRef[];
  unavailableRuns?: NonNullable<Extract<OverviewExperiments, { status: "ok" }>["unavailableRuns"]>;
}

/**
 * Splits running Experiments into "needs a decision" and "is failing".
 *
 * An Experiment can appear in both: a Run can be statistically ready and also
 * have SRM firing, and hiding the second behind the first would invite shipping
 * a result whose assignment is broken. One whose Analysis result is absent lands
 * in neither list and in `noData`, so it is never counted as clear.
 */
export function classifyOverviewExperiments(
  readings: readonly OverviewExperimentReading[],
): OverviewClassification {
  const needingDecision: OverviewDecisionExperiment[] = [];
  const failing: OverviewFailingExperiment[] = [];
  const noData: OverviewExperimentRef[] = [];
  const unavailableRuns: NonNullable<OverviewClassification["unavailableRuns"]>[number][] = [];
  for (const reading of readings) {
    const ref = { id: reading.id, name: reading.name, runId: reading.runId };
    const { summary } = reading;
    if (summary.state === "no_data") {
      noData.push(ref);
      continue;
    }
    if (summary.state === "unavailable") {
      unavailableRuns.push({ ...ref, reason: summary.reason, retryable: summary.retryable });
      continue;
    }
    const decision = decisionReasons(summary);
    if (decision.length > 0) needingDecision.push({ ...ref, reasons: asNonEmpty(decision) });
    const failure = failureReasons(summary);
    if (failure.length > 0) failing.push({ ...ref, reasons: asNonEmpty(failure) });
  }
  const [first, ...rest] = unavailableRuns;
  return {
    needingDecision,
    failing,
    noData,
    ...(first ? { unavailableRuns: [first, ...rest] } : {}),
  };
}

type ReadySummary = Extract<RunAttentionSummary, { state: "ready" }>;

function decisionReasons(summary: ReadySummary): OverviewDecisionReason[] {
  const reasons: OverviewDecisionReason[] = [];
  if (summary.significanceReached) reasons.push("significance_reached");
  if (summary.horizonReached) reasons.push("horizon_reached");
  return reasons;
}

function failureReasons(summary: ReadySummary): OverviewFailureReason[] {
  const reasons: OverviewFailureReason[] = [];
  if (summary.srm) reasons.push("srm_firing");
  if (summary.guardrail) reasons.push("guardrail_breached");
  if (summary.multipleAssignment) reasons.push("multiple_assignment_quarantine");
  return reasons;
}

function asNonEmpty<T>(values: T[]): [T, ...T[]] {
  const [first, ...rest] = values;
  if (first === undefined) throw new Error("overview attention reason list is empty");
  return [first, ...rest];
}
