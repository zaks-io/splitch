import {
  type GuardrailDecision,
  GuardrailDecisionSchema,
  type MetricQueryConfig,
  type MetricRef,
  type MetricVarianceConfig,
  MetricVarianceConfigSchema,
  type Variant,
} from "@splitch/contracts";
import { appScope, type EnvScope, type ExpectedMetricSnapshot, type Repository } from "@splitch/db";
import { experimentStartInvalid } from "./experiment-errors";
import { type ExperimentRow, jsonArray, jsonObject, type RunRow } from "./experiment-model";
import { resolveMetricVarianceConfig } from "./experiment-start-analysis";
import { frozenMetricQueryConfig } from "./experiment-start-metric-query";
import { runSnapshotRow } from "./run-snapshot";
import { appendMeasurementRunSnapshot, type RunSnapshotDelivery } from "./run-snapshot-delivery";

type MetricRow = NonNullable<Awaited<ReturnType<Repository["experiments"]["getMetric"]>>>;
type Result<T> = { ok: true; value: T } | { ok: false; response: Response };

export interface PreparedMeasurementSnapshot {
  metricQueryConfig: MetricQueryConfig[];
  guardrailDecisions: GuardrailDecision[];
  metricVarianceConfig: MetricVarianceConfig[];
  metricSnapshots: ExpectedMetricSnapshot[];
}

function isMeasurementEdit(body: Record<string, unknown>): boolean {
  return (
    body.metrics !== undefined ||
    body.guardrailMetrics !== undefined ||
    body.conversionWindowMs !== undefined
  );
}

/**
 * Prepare a recomputed Tinybird Run Snapshot for a mid-Run measurement edit
 * (ADR-0003 / ADR-0047).
 *
 * The Run's frozen decision family, locked Guardrail decisions, locked variance
 * rules, assignment config, and Run commitments (analysis_version, target_n,
 * planned_duration, pre_registration) stay untouched. Post-start additions ride
 * in the appended snapshot as exploratory (outside `decision_family`, and with
 * `guardrail_locked_at_run_start: false` / `threshold_locked_at_run_start: false`).
 */
function invalidMeasurement(path: string[], message: string, requestId: string): Result<never> {
  return { ok: false, response: experimentStartInvalid([{ path, message }], requestId) };
}

async function prepareMeasurementSnapshot(
  repo: Repository,
  scope: EnvScope,
  experiment: ExperimentRow,
  runningRun: RunRow,
  body: Record<string, unknown>,
  requestId: string,
): Promise<Result<PreparedMeasurementSnapshot>> {
  const conversionWindowMs =
    body.conversionWindowMs !== undefined
      ? (body.conversionWindowMs as number)
      : experiment.conversionWindowMs;
  if (!Number.isSafeInteger(conversionWindowMs) || conversionWindowMs < 0) {
    return invalidMeasurement(
      ["body", "conversionWindowMs"],
      "conversionWindowMs must be a non-negative integer",
      requestId,
    );
  }

  const lockedGuardrails = parseLockedGuardrails(runningRun, requestId);
  if (!lockedGuardrails.ok) return lockedGuardrails;
  const lockedVariance = parseLockedVarianceConfig(runningRun, requestId);
  if (!lockedVariance.ok) return lockedVariance;

  const lockedDecisionIds = lockedMetricIds(runningRun.decisionFamily);
  const lockedGuardrailIds = uniqueIds(lockedGuardrails.value.map((g) => g.metric_id));
  const nextMetricIds = metricRefIds(body.metrics, experiment.metrics);
  const nextGuardrailIds = metricRefIds(body.guardrailMetrics, experiment.guardrailMetrics);
  const allMetricIds = uniqueIds([
    ...lockedDecisionIds,
    ...lockedGuardrailIds,
    ...nextMetricIds,
    ...nextGuardrailIds,
  ]);
  const rows = await loadMetrics(repo, scope.appId, allMetricIds);
  const missing = allMetricIds.filter((metricId) => !rows.has(metricId));
  if (missing.length > 0) {
    return {
      ok: false,
      response: experimentStartInvalid(
        missing.map((id) => ({
          path: ["body", "metrics", id],
          message: `Metric ${id} must belong to this App`,
        })),
        requestId,
      ),
    };
  }

  const lockedGuardrailSet = new Set(lockedGuardrailIds);
  const exploratoryGuardrailIds = nextGuardrailIds.filter((id) => !lockedGuardrailSet.has(id));
  const exploratoryGuardrails = buildExploratoryGuardrails(
    rows,
    exploratoryGuardrailIds,
    runTreatmentVariants(runningRun),
    requestId,
  );
  if (!exploratoryGuardrails.ok) return exploratoryGuardrails;

  const metricQueryConfig = await frozenMetricQueryConfig(
    repo,
    scope.appId,
    rows,
    allMetricIds,
    conversionWindowMs,
    runningRun.targetingKeyType,
    requestId,
  );
  if (!metricQueryConfig.ok) return metricQueryConfig;

  return {
    ok: true,
    value: {
      metricQueryConfig: metricQueryConfig.value,
      guardrailDecisions: [...lockedGuardrails.value, ...exploratoryGuardrails.value],
      metricVarianceConfig: mergeVarianceConfig(lockedVariance.value, rows, allMetricIds),
      metricSnapshots: [...rows.values()],
    },
  };
}

export function prepareLiveMeasurementSnapshot(
  repo: Repository,
  scope: EnvScope,
  experiment: ExperimentRow,
  runningRun: RunRow | null,
  body: Record<string, unknown>,
  requestId: string,
): Promise<Result<PreparedMeasurementSnapshot> | null> {
  if (!runningRun || !isMeasurementEdit(body)) return Promise.resolve(null);
  return prepareMeasurementSnapshot(repo, scope, experiment, runningRun, body, requestId);
}

export function expectedExperimentState(
  experiment: ExperimentRow,
  prepared: PreparedMeasurementSnapshot | null,
) {
  return {
    updatedAt: experiment.updatedAt,
    ...(prepared
      ? {
          metrics: experiment.metrics,
          guardrailMetrics: experiment.guardrailMetrics,
          conversionWindowMs: experiment.conversionWindowMs,
          metricSnapshots: prepared.metricSnapshots,
        }
      : {}),
  };
}

/**
 * `analysis_run_inputs` orders by `started_at DESC, snapshot_at DESC LIMIT 1`.
 * Every Experiment PATCH advances `updatedAt` strictly past both the prior
 * `experiment.updatedAt` and any live `run.startedAt` so neither concurrent
 * measurement PATCHes nor slower metadata PATCHes can move the ordering
 * timestamp backward.
 */
function monotonicExperimentTimestamp(
  now: string,
  experimentUpdatedAt: string,
  runStartedAt: string | null,
): string {
  const candidates = [Date.parse(now)];
  for (const prior of [experimentUpdatedAt, runStartedAt]) {
    if (!prior) continue;
    const ms = Date.parse(prior);
    if (Number.isFinite(ms)) candidates.push(ms + 1);
  }
  const finite = candidates.filter((ms) => Number.isFinite(ms));
  if (finite.length === 0) return now;
  return new Date(Math.max(...finite)).toISOString();
}

export function stampExperimentUpdate(
  patch: { updatedAt?: string },
  now: string,
  experiment: ExperimentRow,
  runningRun: RunRow | null,
): void {
  patch.updatedAt = monotonicExperimentTimestamp(
    now,
    experiment.updatedAt,
    runningRun?.startedAt ?? null,
  );
}

export async function shipMeasurementRunSnapshot(
  delivery: RunSnapshotDelivery | undefined,
  run: RunRow | null,
  scope: EnvScope,
  prepared: PreparedMeasurementSnapshot | null,
  committedUpdatedAt: string,
): Promise<boolean | undefined> {
  if (!run || !prepared) return undefined;
  return appendMeasurementRunSnapshot(
    delivery,
    { ...scope, experimentId: run.experimentId, runId: run.id },
    () => runSnapshotRow(run, scope, prepared.metricQueryConfig, committedUpdatedAt, prepared),
  );
}

function parseLockedGuardrails(run: RunRow, requestId: string): Result<GuardrailDecision[]> {
  const parsed = GuardrailDecisionSchema.array().safeParse(jsonArray(run.guardrailDecisions));
  if (!parsed.success) {
    return invalidMeasurement(
      ["body", "guardrailMetrics"],
      "This Run predates guardrail freezing and cannot recompute mid-Run measurement edits; re-Start the Run.",
      requestId,
    );
  }
  return { ok: true, value: parsed.data };
}

function parseLockedVarianceConfig(run: RunRow, requestId: string): Result<MetricVarianceConfig[]> {
  const parsed = MetricVarianceConfigSchema.array().safeParse(jsonArray(run.metricVarianceConfig));
  if (!parsed.success) {
    return invalidMeasurement(
      ["body", "metrics"],
      "This Run's frozen metric variance config is malformed and cannot recompute mid-Run measurement edits; re-Start the Run.",
      requestId,
    );
  }
  return { ok: true, value: parsed.data };
}

function metricRefIds(bodyValue: unknown, storedRaw: string): string[] {
  const refs =
    bodyValue !== undefined ? (bodyValue as MetricRef[]) : jsonArray<MetricRef>(storedRaw);
  return uniqueIds(refs.map((ref) => ref.metricId));
}

function buildExploratoryGuardrails(
  rows: Map<string, MetricRow>,
  exploratoryIds: string[],
  treatments: string[],
  requestId: string,
): Result<GuardrailDecision[]> {
  if (exploratoryIds.length === 0) return { ok: true, value: [] };
  const bounded: Array<{ metricId: string; threshold: number }> = [];
  const unbounded: string[] = [];
  for (const metricId of exploratoryIds) {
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
          message: `guardrail Metric ${metricId} has no downsideThresholdPct, so no result could ever breach it. PATCH the Metric with a downsideThresholdPct, then retry.`,
        })),
        requestId,
      ),
    };
  }
  if (treatments.length === 0) {
    return {
      ok: false,
      response: experimentStartInvalid(
        [
          {
            path: ["body", "guardrailMetrics"],
            message:
              "guardrail Metrics are checked per treatment Variant, and this Run has none besides the Control Variant.",
          },
        ],
        requestId,
      ),
    };
  }
  return {
    ok: true,
    value: bounded.flatMap(({ metricId, threshold }) =>
      treatments.map((variant) => ({
        metric_id: metricId,
        variant,
        downside_threshold_pct: threshold,
        guardrail_locked_at_run_start: false,
        threshold_locked_at_run_start: false,
      })),
    ),
  };
}

function mergeVarianceConfig(
  locked: MetricVarianceConfig[],
  rows: Map<string, MetricRow>,
  allMetricIds: string[],
): MetricVarianceConfig[] {
  const lockedById = new Map(locked.map((entry) => [entry.metric_id, entry]));
  return allMetricIds.map(
    (metricId) => lockedById.get(metricId) ?? resolveMetricVarianceConfig(rows, metricId),
  );
}

function runTreatmentVariants(run: RunRow): string[] {
  const allocation = jsonObject<Record<string, number>>(run.allocation) ?? {};
  const variants = jsonArray<Variant>(run.variantSet);
  const control = variants.find((variant) => variant.id === run.controlVariantId)?.name;
  return Object.keys(allocation)
    .filter((name) => name !== control)
    .sort();
}

function lockedMetricIds(raw: string): string[] {
  return uniqueIds(
    jsonArray<{ metricId?: string; metric_id?: string }>(raw)
      .map((entry) => entry.metricId ?? entry.metric_id ?? null)
      .filter((id): id is string => typeof id === "string"),
  );
}

async function loadMetrics(
  repo: Repository,
  appId: string,
  metricIds: string[],
): Promise<Map<string, MetricRow>> {
  const rows = await repo.experiments.listMetricsByIds(appScope(appId), metricIds);
  return new Map(rows.map((row) => [row.id, row]));
}

function uniqueIds(ids: readonly string[]): string[] {
  return [...new Set(ids)];
}
