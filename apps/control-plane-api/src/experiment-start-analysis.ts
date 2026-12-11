import {
  DEFAULT_CUPED,
  DEFAULT_CUPED_COVERAGE_THRESHOLD_PCT,
  DEFAULT_WINSORIZE,
  DEFAULT_WINSORIZE_PCT,
  type GuardrailDecision,
  isPresenceMetric,
  MetricKindSchema,
  type MetricQueryConfig,
  type MetricRef,
  type MetricVarianceConfig,
} from "@splitch/contracts";
import { appScope, type ExpectedMetricSnapshot, type Repository } from "@splitch/db";
import { experimentStartInvalid } from "./experiment-errors";
import { frozenMetricQueryConfig } from "./experiment-start-metric-query";

type MetricRow = NonNullable<Awaited<ReturnType<Repository["experiments"]["getMetric"]>>>;
type Result<T> = { ok: true; value: T } | { ok: false; response: Response };

export interface FrozenAnalysisConfig {
  metricSnapshots: ExpectedMetricSnapshot[];
  guardrailDecisions: GuardrailDecision[];
  // Query inputs travel with the replaceable Tinybird snapshot. They are not
  // persisted on the Run because measurement edits keep the same Run id.
  metricQueryConfig: MetricQueryConfig[];
  metricVarianceConfig: MetricVarianceConfig[];
}

/**
 * Resolve the per-Metric analysis rules once, at Start, for the Run to freeze.
 * Reading them from the Metric rows at analysis time instead would let a Metric
 * edited mid-Run restate an already-decided result (variance-reduction.md,
 * ADR-0016), and until this existed the guardrail thresholds never reached the
 * engine at all, so every guardrail check passed by default.
 *
 * Guardrails expand per treatment Variant because a GuardrailDecision is per
 * (Metric, Variant): the Control arm is the comparison baseline, not a subject
 * of the check.
 */
export async function frozenAnalysisConfig(
  repo: Repository,
  appId: string,
  refs: {
    metrics: MetricRef[];
    guardrailMetrics: MetricRef[];
    activationMetricId?: string | null;
  },
  treatments: string[],
  conversionWindowMs: number,
  targetingKeyType: string,
  requestId: string,
): Promise<Result<FrozenAnalysisConfig>> {
  const guardrailIds = uniqueIds(refs.guardrailMetrics);
  const analyzedIds = uniqueIds([...refs.metrics, ...refs.guardrailMetrics]);
  const validationIds = [
    ...analyzedIds,
    ...(refs.activationMetricId ? [refs.activationMetricId] : []),
  ];
  const rows = await loadMetrics(repo, appId, validationIds);
  const missing = [...new Set(validationIds)].filter((metricId) => !rows.has(metricId));
  if (missing.length > 0) {
    return {
      ok: false,
      response: experimentStartInvalid(
        missing.map((metricId) => ({
          path: ["body", "metrics", metricId],
          message: `Metric ${metricId} must belong to this App`,
        })),
        requestId,
      ),
    };
  }

  const bounded: Array<{ metricId: string; threshold: number }> = [];
  const unbounded: string[] = [];
  for (const metricId of guardrailIds) {
    const threshold = rows.get(metricId)?.downsideThresholdPct;
    if (typeof threshold === "number") bounded.push({ metricId, threshold });
    else unbounded.push(metricId);
  }
  if (unbounded.length > 0) {
    return {
      ok: false,
      response: experimentStartInvalid(
        unbounded.map((metricId) => ({
          path: ["body", "guardrailMetrics", metricId],
          message: `guardrail Metric ${metricId} has no downsideThresholdPct, so no result could ever breach it. PATCH the Metric with a downsideThresholdPct, then Start.`,
        })),
        requestId,
      ),
    };
  }
  const treatmentError = treatmentAllocationError(
    bounded.length > 0,
    refs.metrics.length > 0,
    treatments.length,
    requestId,
  );
  if (treatmentError) return { ok: false, response: treatmentError };

  const metricQueryConfig = await frozenMetricQueryConfig(
    repo,
    appId,
    rows,
    analyzedIds,
    conversionWindowMs,
    targetingKeyType,
    requestId,
  );
  if (!metricQueryConfig.ok) return metricQueryConfig;

  return {
    ok: true,
    value: {
      metricSnapshots: [...rows.values()],
      guardrailDecisions: bounded.flatMap(({ metricId, threshold }) =>
        treatments.map((variant) => ({
          metric_id: metricId,
          variant,
          downside_threshold_pct: threshold,
          guardrail_locked_at_run_start: true,
          threshold_locked_at_run_start: true,
        })),
      ),
      metricQueryConfig: metricQueryConfig.value,
      metricVarianceConfig: analyzedIds.map((metricId) =>
        resolveMetricVarianceConfig(rows, metricId),
      ),
    },
  };
}

function treatmentAllocationError(
  hasGuardrails: boolean,
  hasDecisionMetrics: boolean,
  treatmentCount: number,
  requestId: string,
): Response | null {
  if (treatmentCount > 0) return null;
  if (hasGuardrails) {
    return experimentStartInvalid(
      [
        {
          path: ["body", "allocation"],
          message:
            "guardrail Metrics are checked per treatment Variant, and this allocation has none besides the Control Variant. Allocate a treatment Variant, or drop the guardrail Metrics.",
        },
      ],
      requestId,
    );
  }
  if (hasDecisionMetrics) {
    return experimentStartInvalid(
      [
        {
          path: ["body", "allocation"],
          message:
            "decision Metrics are expanded per treatment Variant, and this allocation has none besides the Control Variant. Allocate a treatment Variant, or drop the decision Metrics.",
        },
      ],
      requestId,
    );
  }
  return null;
}

async function loadMetrics(
  repo: Repository,
  appId: string,
  metricIds: string[],
): Promise<Map<string, MetricRow>> {
  const scope = appScope(appId);
  const rows = await repo.experiments.listMetricsByIds(scope, metricIds);
  return new Map(rows.map((row) => [row.id, row]));
}

/**
 * A null knob on the Metric means "no preference". The Run states every knob
 * explicitly, because the point of freezing is that a re-analysis reproduces the
 * original numbers without consulting a Metric row that may have been edited
 * since, and "unset" would resolve against whatever the engine defaults to then.
 */
export function resolveMetricVarianceConfig(
  rows: Map<string, MetricRow>,
  metricId: string,
): MetricVarianceConfig {
  const row = rows.get(metricId);
  if (!row) throw new Error(`prepareStart: Metric ${metricId} was not loaded`);
  return {
    metric_id: metricId,
    winsorize: isPresenceMetric(MetricKindSchema.parse(row.kind))
      ? false
      : (row.winsorize ?? DEFAULT_WINSORIZE),
    winsorize_pct: row.winsorizePct ?? DEFAULT_WINSORIZE_PCT,
    // A ratio Metric is estimated by the delta method, which the engine never
    // CUPED-adjusts; freezing `true` would report a technique that never ran.
    cuped: row.kind === "ratio" ? false : (row.cuped ?? DEFAULT_CUPED),
    cuped_coverage_threshold_pct:
      row.cupedCoverageThresholdPct ?? DEFAULT_CUPED_COVERAGE_THRESHOLD_PCT,
  };
}

function uniqueIds(refs: MetricRef[]): string[] {
  return [...new Set(refs.map((ref) => ref.metricId))];
}
