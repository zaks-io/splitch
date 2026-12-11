import { and, eq } from "drizzle-orm";
import { experiments, runs } from "../schema/index";
import type { ApprovalCommit } from "./approval-types";
import { type AuditContext, auditStatement } from "./audit-event-write";
import type { Db } from "./client";
import { approvalAppliedStatements } from "./experiment-start-approval";
import {
  endCurrentRunStatement,
  enqueueRunPublicationStatement,
  hasExpectedDraft,
  insertRunSnapshotDeliveryStatement,
  insertRunStatement,
  startGuard,
  updateExperimentStartedStatement,
} from "./experiment-start-run-sql";
import type { ExpectedMetricSnapshot } from "./metric-run-lock";
import { readRunStartReset } from "./run-snapshot-deliveries";
import type { EnvScope } from "./scope";
import { assertMintedScope } from "./scope";
import type { ScopedTable } from "./scoped-table";

type ExperimentRow = typeof experiments.$inferSelect;
type RunRow = typeof runs.$inferSelect;
type RunInsert = typeof runs.$inferInsert;

export type StartRunExpectedDraft = Pick<
  ExperimentRow,
  "draftAllocation" | "draftSalt" | "draftTargetingRules" | "draftSegmentIds" | "liveRunId"
> & {
  defaultVariantId: string;
  metricSnapshots: readonly ExpectedMetricSnapshot[];
  metrics?: string;
  guardrailMetrics?: string;
  conversionWindowMs?: number;
};

type NonNullableFields<T> = { [Key in keyof T]: NonNullable<T[Key]> };

export type StartRunInput = {
  audit?: AuditContext;
  experimentId: string;
  flagId: string;
  expectedDraft: StartRunExpectedDraft;
  run: Omit<
    RunInsert,
    "appId" | "environmentId" | "experimentId" | "runNumber" | "status" | "controlVariantId"
  > &
    // `horizon` and `metricVarianceConfig` have column defaults, which would make
    // them optional here and let a caller register a stopping rule or a
    // variance-reduction rule it never chose. The Run is the only home for both
    // (ADR-0014, variance-reduction.md), so Start must state them (ADR-0036).
    Required<Pick<RunInsert, "horizon" | "metricVarianceConfig">> &
    // Nullable only so legacy rows load. A new Run always records the analysis
    // version and planned duration it committed to (ADR-0059).
    NonNullableFields<Required<Pick<RunInsert, "analysisVersion" | "plannedDurationDays">>>;
  endedAt: string;
  snapshotPayload: string;
  expectedResetId: string | null;
  updatedAt: string;
  updatedBy?: string | null;
  approval?: ApprovalCommit;
};

export type StartRunResult =
  | { ok: true; run: RunRow; previous: RunRow | null }
  | { ok: false; reason: "experiment_not_found" | "stale_draft" | "identity_reset" };

export function makeStartRun(
  db: Db,
  experimentsTable: ScopedTable<typeof experiments>,
  runsTable: ScopedTable<typeof runs>,
) {
  return async function startRun(scope: EnvScope, input: StartRunInput): Promise<StartRunResult> {
    assertMintedScope(scope);
    assertApprovalMatchesRun(input);
    assertControlInFrozenVariantSet(input.expectedDraft.defaultVariantId, input.run.variantSet);
    const state = await loadStartState(db, experimentsTable, runsTable, scope, input);
    if (!state.ok) return state;

    const committed = await runStartBatch(db, scope, input);
    if (!committed) return refusedStart(db, scope, input.expectedResetId);

    const run = await runsTable.findOne(scope, eq(runs.id, input.run.id));
    if (!run) throw new Error("startRun: committed Run could not be reloaded");
    const previous = state.previous
      ? await runsTable.findOne(scope, eq(runs.id, state.previous.id))
      : null;
    return { ok: true, run, previous: previous ?? state.previous };
  };
}

async function refusedStart(
  db: Db,
  scope: EnvScope,
  expectedResetId: string | null,
): Promise<Extract<StartRunResult, { ok: false }>> {
  const reset = await readRunStartReset(db, scope);
  const fenced = reset?.blocked || (reset?.resetId ?? null) !== expectedResetId;
  return { ok: false, reason: fenced ? "identity_reset" : "stale_draft" };
}

function assertApprovalMatchesRun({ approval, run }: StartRunInput): void {
  if (
    approval &&
    (approval.resultingResourceId !== run.id || approval.reviewedAt !== run.startedAt)
  ) {
    throw new Error("startRun: Approval does not match the frozen Run");
  }
}

function assertControlInFrozenVariantSet(controlVariantId: string, variantSetJson: string): void {
  let variantSet: unknown;
  try {
    variantSet = JSON.parse(variantSetJson);
  } catch {
    throw new Error("startRun: frozen Variant set is not valid JSON");
  }
  if (
    !Array.isArray(variantSet) ||
    !variantSet.some(
      (variant) =>
        typeof variant === "object" &&
        variant !== null &&
        "id" in variant &&
        variant.id === controlVariantId,
    )
  ) {
    throw new Error(
      `startRun: Control Variant ${controlVariantId} is absent from the frozen Variant set`,
    );
  }
}

async function loadStartState(
  db: Db,
  experimentsTable: ScopedTable<typeof experiments>,
  runsTable: ScopedTable<typeof runs>,
  scope: EnvScope,
  input: StartRunInput,
): Promise<{ ok: true; previous: RunRow | null } | Extract<StartRunResult, { ok: false }>> {
  const current = await experimentsTable.findOne(scope, eq(experiments.id, input.experimentId));
  if (!current) return { ok: false, reason: "experiment_not_found" };
  if (!hasExpectedDraft(current, input.expectedDraft)) {
    return refusedStart(db, scope, input.expectedResetId);
  }

  const runningRows = await runsTable.findMany(
    scope,
    and(eq(runs.experimentId, input.experimentId), eq(runs.status, "running")),
  );
  if (runningRows.length > 1) {
    throw new Error("startRun: multiple running Runs for one Experiment");
  }
  return { ok: true, previous: runningRows[0] ?? null };
}

async function runStartBatch(db: Db, scope: EnvScope, input: StartRunInput): Promise<boolean> {
  const d1 = db.$client;
  const guard = startGuard(scope, input);
  const batch = await db.batchConfigStatements(scope, [
    endCurrentRunStatement(d1, scope, input, guard),
    insertRunStatement(d1, scope, input, guard),
    updateExperimentStartedStatement(d1, input, guard),
    insertRunSnapshotDeliveryStatement(d1, scope, input),
    ...(input.approval ? approvalAppliedStatements(d1, scope, input.approval, input.run.id) : []),
    startAuditStatement(d1, scope, input),
    enqueueRunPublicationStatement(d1, scope, input),
  ]);
  const [, inserted, updated, delivery, review] = batch.map(({ results }) => results.length);
  if (inserted === 0 && updated === 0 && delivery === 0) return false;
  if (inserted !== 1 || updated !== 1 || delivery !== 1) {
    throw new Error("startRun: guarded D1 batch produced an inconsistent result");
  }
  if (input.approval && review !== 1) {
    throw new Error("startRun: the Run started but its Approval Review did not land");
  }
  return true;
}

function startAuditStatement(d1: D1Database, scope: EnvScope, input: StartRunInput) {
  return auditStatement(d1, scope, {
    actorRef: input.audit?.actorRef ?? input.run.createdBy ?? null,
    actorVia: input.audit?.actorVia ?? input.approval?.reviewedVia ?? null,
    requestId: input.audit?.requestId ?? input.approval?.audit?.requestId ?? null,
    changedAt: input.run.startedAt,
    action: "experiments_start",
    resourceType: "run",
    resourceId: input.run.id,
    environmentId: scope.environmentId,
    targetVersion: input.run.configHash,
    runId: input.run.id,
    approvalRequestId: input.approval?.requestId ?? null,
  });
}
