import { eq, sql } from "drizzle-orm";
import { experiments } from "../schema/index";
import type { EnvScope, TenantScope } from "./scope";

/**
 * Atomic SQLite predicate ensuring no running Run in this App references
 * `metricId` directly, via a Ratio Metric operand, or on its Experiment row.
 * Closes the TOCTOU window between the handler's pre-check and `UPDATE`/`DELETE
 * metrics` so Start cannot freeze a Metric or Ratio operand that is mutated out
 * from under it (ADR-0002 / ADR-0003).
 */
export function metricNotLockedByRunningRun(scope: TenantScope, metricId: string) {
  return sql`NOT EXISTS (
    SELECT 1
    FROM runs AS live
    LEFT JOIN experiments AS exp
      ON exp.app_id = live.app_id
      AND exp.environment_id = live.environment_id
      AND exp.id = live.experiment_id
    JOIN metrics AS target
      ON target.app_id = ${scope.appId}
      AND (
        target.id = ${metricId}
        OR (
          target.kind = 'ratio'
          AND (
            target.numerator_metric_id = ${metricId}
            OR target.denominator_metric_id = ${metricId}
          )
        )
      )
    WHERE live.app_id = ${scope.appId}
      AND live.status = 'running'
      AND (
        live.activation_metric_id = target.id
        OR exp.activation_metric_id = target.id
        OR EXISTS (
          SELECT 1 FROM json_each(COALESCE(live.decision_family, '[]'))
          WHERE COALESCE(json_extract(value, '$.metricId'), json_extract(value, '$.metric_id')) = target.id
        )
        OR EXISTS (
          SELECT 1 FROM json_each(COALESCE(live.guardrail_decisions, '[]'))
          WHERE COALESCE(json_extract(value, '$.metricId'), json_extract(value, '$.metric_id')) = target.id
        )
        OR EXISTS (
          SELECT 1 FROM json_each(COALESCE(exp.metrics, '[]'))
          WHERE COALESCE(json_extract(value, '$.metricId'), json_extract(value, '$.metric_id')) = target.id
        )
        OR EXISTS (
          SELECT 1 FROM json_each(COALESCE(exp.guardrail_metrics, '[]'))
          WHERE COALESCE(json_extract(value, '$.metricId'), json_extract(value, '$.metric_id')) = target.id
        )
      )
  )`;
}

export interface ExpectedMetricSnapshot {
  id: string;
  kind: string;
  eventDefinitionId: string | null;
  eventFieldName: string | null;
  numeratorMetricId: string | null;
  denominatorMetricId: string | null;
  downsideThresholdPct: number | null;
  winsorize: boolean | null;
  winsorizePct: number | null;
  cuped: boolean | null;
  cupedCoverageThresholdPct: number | null;
  horizonStartMs: number | null;
  horizonEndMs: number | null;
}

/**
 * Atomic SQLite predicate ensuring every Metric (and Ratio operand) read while
 * preparing a live-Run measurement snapshot still has the exact definition in
 * `metrics` when `UPDATE experiments` commits. Closes the race where an
 * unreferenced Metric is mutated or deleted between snapshot preparation and
 * Experiment commit.
 */
export function metricsMatchPreparedSnapshots(
  scope: TenantScope,
  expected: readonly ExpectedMetricSnapshot[],
) {
  const encoded = JSON.stringify(
    expected.map((m) => ({
      id: m.id,
      kind: m.kind,
      eventDefinitionId: m.eventDefinitionId,
      eventFieldName: m.eventFieldName,
      numeratorMetricId: m.numeratorMetricId,
      denominatorMetricId: m.denominatorMetricId,
      downsideThresholdPct: m.downsideThresholdPct,
      winsorize: m.winsorize === null ? null : m.winsorize ? 1 : 0,
      winsorizePct: m.winsorizePct,
      cuped: m.cuped === null ? null : m.cuped ? 1 : 0,
      cupedCoverageThresholdPct: m.cupedCoverageThresholdPct,
      horizonStartMs: m.horizonStartMs,
      horizonEndMs: m.horizonEndMs,
    })),
  );
  return sql`NOT EXISTS (
    SELECT 1
    FROM json_each(${encoded}) AS exp_m
    LEFT JOIN metrics AS m
      ON m.app_id = ${scope.appId}
      AND m.id = json_extract(exp_m.value, '$.id')
    WHERE m.id IS NULL
      OR m.kind IS NOT json_extract(exp_m.value, '$.kind')
      OR m.event_definition_id IS NOT json_extract(exp_m.value, '$.eventDefinitionId')
      OR m.event_field_name IS NOT json_extract(exp_m.value, '$.eventFieldName')
      OR m.numerator_metric_id IS NOT json_extract(exp_m.value, '$.numeratorMetricId')
      OR m.denominator_metric_id IS NOT json_extract(exp_m.value, '$.denominatorMetricId')
      OR m.downside_threshold_pct IS NOT json_extract(exp_m.value, '$.downsideThresholdPct')
      OR m.winsorize IS NOT json_extract(exp_m.value, '$.winsorize')
      OR m.winsorize_pct IS NOT json_extract(exp_m.value, '$.winsorizePct')
      OR m.cuped IS NOT json_extract(exp_m.value, '$.cuped')
      OR m.cuped_coverage_threshold_pct IS NOT json_extract(exp_m.value, '$.cupedCoverageThresholdPct')
      OR m.horizon_start_ms IS NOT json_extract(exp_m.value, '$.horizonStartMs')
      OR m.horizon_end_ms IS NOT json_extract(exp_m.value, '$.horizonEndMs')
  )`;
}

export type ExpectedExperimentState = {
  updatedAt: string;
  metrics?: string;
  guardrailMetrics?: string;
  conversionWindowMs?: number;
  metricSnapshots?: readonly ExpectedMetricSnapshot[];
};

export function expectedExperimentPredicates(scope: EnvScope, expected?: ExpectedExperimentState) {
  if (!expected) return [];
  const clauses = [eq(experiments.updatedAt, expected.updatedAt)];
  if (expected.metrics !== undefined) clauses.push(eq(experiments.metrics, expected.metrics));
  if (expected.guardrailMetrics !== undefined) {
    clauses.push(eq(experiments.guardrailMetrics, expected.guardrailMetrics));
  }
  if (expected.conversionWindowMs !== undefined) {
    clauses.push(eq(experiments.conversionWindowMs, expected.conversionWindowMs));
  }
  if (expected.metricSnapshots?.length) {
    clauses.push(metricsMatchPreparedSnapshots(scope, expected.metricSnapshots));
  }
  return clauses;
}
