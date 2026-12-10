import { sql } from "drizzle-orm";
import type { TenantScope } from "./scope";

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
