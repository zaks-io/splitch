import { and, desc, eq, isNull, ne } from "drizzle-orm";
import { experiments, metrics, runs } from "../schema/index";
import type { Db } from "./client";
import { makePurgeArchivedExperimentsInEnvironment } from "./experiment-archive-purge";
import { makeExperimentBatchReads } from "./experiment-batch-reads";
import { makeEndRun } from "./experiment-end-run";
import { makeStartRun } from "./experiment-start-run";
import { metricNotLockedByRunningRun } from "./metric-run-lock";
import { assertMintedScope, type EnvScope, type TenantScope } from "./scope";
import { type ReadOptions, scopedTable } from "./scoped-table";

const RUN_STATUS_UPDATE_KEYS = new Set(["status", "endedAt", "endReason"]);
const ARCHIVED = "archived";

/**
 * Experiment-domain repository. Per-Environment (require an EnvScope):
 * experiments, runs (ADR-0027). App-scoped: metrics.
 *
 * The `runs` snapshot columns are write-once at Start (ADR-0002/0003); this repo
 * exposes no UPDATE for them. Status/end transitions are the only mutation, and
 * they still route through the scope-bound `update`, so a Run can only be
 * transitioned within its own App+Environment.
 */
export function makeExperimentRepo(db: Db, d1: D1Database) {
  const experimentsTable = scopedTable(db, experiments);
  const runsTable = scopedTable(db, runs);
  const runsWithoutUpdate = {
    findMany: runsTable.findMany,
    findOne: runsTable.findOne,
    insert: runsTable.insert,
    remove: runsTable.remove,
  };
  const metricsTable = scopedTable(db, metrics);
  const startRun = makeStartRun(d1, experimentsTable, runsTable);
  const endRun = makeEndRun(d1, experimentsTable, runsTable);
  const archiveExperiment = makeArchiveExperiment(d1);
  const purgeArchivedExperimentsInEnvironment = makePurgeArchivedExperimentsInEnvironment(d1);
  const findRunningExperimentsForFlag = (scope: EnvScope, flagId: string) =>
    experimentsTable.findMany(
      scope,
      and(eq(experiments.flagId, flagId), eq(experiments.status, "running")),
    );
  const lookups = makeExperimentLookups(experimentsTable);
  const batchReads = makeExperimentBatchReads(db, experimentsTable, runsTable, metricsTable);

  return {
    experiments: experimentsTable,
    // Run snapshots are insert-once. Lifecycle transitions use the narrow
    // methods below; callers cannot reach a generic snapshot UPDATE path.
    runs: runsWithoutUpdate,
    metrics: metricsTable,

    listMetrics(scope: TenantScope, options?: ReadOptions) {
      return metricsTable.findMany(scope, undefined, {
        ...options,
        orderBy: options?.orderBy ?? [desc(metrics.createdAt), desc(metrics.id)],
      });
    },

    ...lookups,
    ...batchReads,

    /**
     * Compare-and-set on `liveRunId`, the same token `startRun` and `endRun`
     * guard on. See `makeUpdateExperiment`.
     */
    updateExperiment: makeUpdateExperiment(experimentsTable),

    archiveExperiment,
    purgeArchivedExperimentsInEnvironment,

    findRunningExperimentsForFlag,

    listExperimentsForFlag(scope: EnvScope, flagId: string) {
      return experimentsTable.findMany(scope, eq(experiments.flagId, flagId));
    },

    async findRunningExperimentForFlag(scope: EnvScope, flagId: string) {
      const rows = await findRunningExperimentsForFlag(scope, flagId);
      if (rows.length > 1) {
        throw new Error("findRunningExperimentForFlag: multiple running Experiments for one Flag");
      }
      return rows[0] ?? null;
    },

    async findRunningExperiment(scope: EnvScope) {
      const rows = await experimentsTable.findMany(scope, eq(experiments.status, "running"));
      return rows[0] ?? null;
    },

    /**
     * Running Experiments in this Environment, optionally bounded.
     *
     * A caller enforcing a fan-out budget passes `limit: budget + 1`: the extra
     * row proves the budget is blown, and proves it WITHOUT materializing the
     * rows the budget exists to refuse. Checking `rows.length` after an unbounded
     * read pays the exact cost it then declines to pay.
     *
     * No `orderBy` is required here and none is imposed: a bounded page is only
     * ever counted and thrown away, because both budgets refuse whole rather than
     * truncating (a truncated attention list renders as "nothing to do"). Any
     * future caller that KEEPS a bounded page owes a total order — see
     * `ReadOptions`.
     */
    listRunningExperiments(scope: EnvScope, options?: ReadOptions) {
      return experimentsTable.findMany(scope, eq(experiments.status, "running"), options);
    },

    /**
     * The true count of running Experiments in this Environment, via `COUNT`
     * rather than materializing rows. A caller that bounds `listRunningExperiments`
     * for its own read budget still owes a total that is not that bound: reporting
     * a bounded page size as if it were the total renders a floor as a total
     * (ADR-0036).
     */
    countRunningExperiments(scope: EnvScope) {
      return experimentsTable.countRows(scope, eq(experiments.status, "running"));
    },

    listRunsForExperiment(scope: EnvScope, experimentId: string, options?: ReadOptions) {
      return runsTable.findMany(scope, eq(runs.experimentId, experimentId), {
        ...options,
        orderBy: options?.orderBy ?? [desc(runs.runNumber), desc(runs.id)],
      });
    },

    async findLatestRunForExperiment(scope: EnvScope, experimentId: string) {
      const rows = await runsTable.findMany(scope, eq(runs.experimentId, experimentId), {
        limit: 1,
        orderBy: [desc(runs.runNumber), desc(runs.id)],
      });
      return rows[0] ?? null;
    },

    countRunsForExperiment(scope: EnvScope, experimentId: string): Promise<number> {
      return runsTable.countRows(scope, eq(runs.experimentId, experimentId));
    },

    getRun(scope: EnvScope, runId: string) {
      return runsTable.findOne(scope, eq(runs.id, runId));
    },

    updateRunStatus(
      scope: EnvScope,
      runId: string,
      patch: Pick<typeof runs.$inferInsert, "status" | "endedAt"> &
        Partial<Pick<typeof runs.$inferInsert, "endReason">>,
    ): Promise<typeof runs.$inferSelect | null> {
      assertRunStatusUpdate(patch);
      return runsTable.update(scope, patch, eq(runs.id, runId)).then((rows) => rows[0] ?? null);
    },

    async nextRunNumber(scope: EnvScope, experimentId: string): Promise<number> {
      const existing = await runsTable.findMany(scope, eq(runs.experimentId, experimentId));
      return existing.reduce((max, run) => Math.max(max, run.runNumber), 0) + 1;
    },

    listRunningRuns(scope: EnvScope) {
      return runsTable.findMany(scope, eq(runs.status, "running"));
    },

    async findRunningRunForExperiment(scope: EnvScope, experimentId: string) {
      const rows = await runsTable.findMany(
        scope,
        and(eq(runs.experimentId, experimentId), eq(runs.status, "running")),
      );
      if (rows.length > 1) {
        throw new Error("findRunningRunForExperiment: multiple running Runs for one Experiment");
      }
      return rows[0] ?? null;
    },

    startRun,
    endRun,

    ...makeMetricMutations(metricsTable),
  };
}

type MetricsTable = ReturnType<typeof scopedTable<typeof metrics>>;

function makeMetricMutations(metricsTable: MetricsTable) {
  return {
    getMetric(scope: TenantScope, metricId: string) {
      return metricsTable.findOne(scope, eq(metrics.id, metricId));
    },

    updateMetric(
      scope: TenantScope,
      metricId: string,
      patch: Partial<
        Pick<
          typeof metrics.$inferInsert,
          | "key"
          | "name"
          | "description"
          | "eventDefinitionId"
          | "eventFieldName"
          | "numeratorMetricId"
          | "denominatorMetricId"
          | "direction"
          | "downsideThresholdPct"
          | "winsorize"
          | "winsorizePct"
          | "cuped"
          | "cupedCoverageThresholdPct"
          | "horizonStartMs"
          | "horizonEndMs"
        >
      >,
    ): Promise<typeof metrics.$inferSelect | null> {
      return metricsTable
        .update(
          scope,
          patch,
          and(eq(metrics.id, metricId), metricNotLockedByRunningRun(scope, metricId)),
        )
        .then((rows) => rows[0] ?? null);
    },

    removeMetric(scope: TenantScope, metricId: string): Promise<number> {
      return metricsTable.remove(
        scope,
        and(eq(metrics.id, metricId), metricNotLockedByRunningRun(scope, metricId)),
      );
    },
  };
}

function liveRunIdIs(expected: string | null) {
  return expected === null ? isNull(experiments.liveRunId) : eq(experiments.liveRunId, expected);
}

type ExperimentsTable = ReturnType<typeof scopedTable<typeof experiments>>;

type ExperimentUpdatePatch = Partial<
  Pick<
    typeof experiments.$inferInsert,
    | "key"
    | "flagId"
    | "name"
    | "description"
    | "hypothesis"
    | "owner"
    | "tags"
    | "status"
    | "targetingKeyField"
    | "targetingKeyType"
    | "confidenceLevel"
    | "defaultVariantId"
    | "metrics"
    | "guardrailMetrics"
    | "activationMetricId"
    | "conversionWindowMs"
    | "dimensions"
    | "draftAllocation"
    | "draftSalt"
    | "draftTargetingRules"
    | "draftSegmentIds"
    | "liveRunId"
    | "updatedAt"
    | "updatedBy"
  >
>;

/**
 * Compare-and-set on `liveRunId`, the same token `startRun` and `endRun` guard
 * on. A caller reads the Experiment, decides which fields it may write against
 * the Run that read showed, and then passes that Run id back here; the UPDATE
 * matches no row if a Run started or ended in between.
 *
 * Without it a PATCH decided while the Experiment was a draft could land on a
 * row that a Run has since frozen, re-bucketing a live sample. ADR-0002 makes
 * that impossible by construction, and this is the write-path half of "by
 * construction". `expectedLiveRunId` is required, not optional, so no caller
 * can skip the check by forgetting it. A `null` result means either "no such
 * Experiment" or "lost the race" — the caller re-reads to tell them apart.
 */
type ExpectedExperimentState = {
  updatedAt: string;
  metrics?: string;
  guardrailMetrics?: string;
  conversionWindowMs?: number;
};

function makeUpdateExperiment(table: ExperimentsTable) {
  return (
    scope: EnvScope,
    experimentId: string,
    patch: ExperimentUpdatePatch,
    expectedLiveRunId: string | null,
    expected?: ExpectedExperimentState,
  ): Promise<typeof experiments.$inferSelect | null> =>
    table
      .update(
        scope,
        patch,
        and(
          eq(experiments.id, experimentId),
          liveRunIdIs(expectedLiveRunId),
          ...(expected ? [eq(experiments.updatedAt, expected.updatedAt)] : []),
          ...(expected?.metrics !== undefined ? [eq(experiments.metrics, expected.metrics)] : []),
          ...(expected?.guardrailMetrics !== undefined
            ? [eq(experiments.guardrailMetrics, expected.guardrailMetrics)]
            : []),
          ...(expected?.conversionWindowMs !== undefined
            ? [eq(experiments.conversionWindowMs, expected.conversionWindowMs)]
            : []),
        ),
      )
      .then((rows) => rows[0] ?? null);
}

function makeExperimentLookups(table: ExperimentsTable) {
  return {
    getExperiment: makeGetExperiment(table),
    /** Includes archived rows — delete idempotency and retention-aware callers. */
    peekExperiment: (scope: EnvScope, experimentId: string) =>
      table.findOne(scope, eq(experiments.id, experimentId)),
    findExperimentByKey: (scope: EnvScope, key: string) =>
      table.findOne(scope, eq(experiments.key, key)),
    listExperiments: (scope: EnvScope, options?: ReadOptions) =>
      table.findMany(scope, ne(experiments.status, ARCHIVED), {
        ...options,
        orderBy: options?.orderBy ?? [desc(experiments.createdAt), desc(experiments.id)],
      }),
  };
}

/** Default get hides archived rows (soft-delete list/read surfaces). */
function makeGetExperiment(table: ExperimentsTable) {
  return async (scope: EnvScope, experimentId: string) => {
    const row = await table.findOne(scope, eq(experiments.id, experimentId));
    return row && row.status !== ARCHIVED ? row : null;
  };
}

/**
 * Soft-delete an Experiment: set `status = archived`, keep every Run row.
 *
 * Refuses when a Run is `running` or `live_run_id` is set, so a Start that
 * commits after the handler's guard read but before this write cannot be
 * archived out from under a live sample (fail closed → 0 changes). Already
 * archived rows are a no-op for the UPDATE (`status != archived` guard); the
 * handler treats a re-read of `archived` as idempotent success.
 */
function makeArchiveExperiment(d1: D1Database) {
  return async function archiveExperiment(
    scope: EnvScope,
    experimentId: string,
    audit: { updatedAt: string; updatedBy: string },
  ): Promise<number> {
    assertMintedScope(scope);
    const result = await d1
      .prepare(
        `UPDATE experiments
         SET status = 'archived', live_run_id = NULL, updated_at = ?, updated_by = ?
         WHERE app_id = ? AND environment_id = ? AND id = ?
           AND live_run_id IS NULL
           AND status != 'archived'
           AND NOT EXISTS (
             SELECT 1 FROM runs AS live
             WHERE live.app_id = ? AND live.environment_id = ? AND live.experiment_id = ?
               AND live.status = 'running'
           )
         RETURNING id`,
      )
      .bind(
        audit.updatedAt,
        audit.updatedBy,
        scope.appId,
        scope.environmentId,
        experimentId,
        scope.appId,
        scope.environmentId,
        experimentId,
      )
      .run();
    return result.meta.changes;
  };
}

function assertRunStatusUpdate(patch: Record<string, unknown>): void {
  for (const key of Object.keys(patch)) {
    if (!RUN_STATUS_UPDATE_KEYS.has(key)) {
      throw new Error(`updateRunStatus: cannot update immutable Run snapshot field "${key}"`);
    }
  }
}
