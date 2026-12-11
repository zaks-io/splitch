import type { ApprovalCommit, AuditContext, EnvScope } from "@splitch/db";
import { nowIso } from "./app-environment-model";
import type { ConfigStoreAccess } from "./config-store-access";
import { ENVIRONMENT_SNAPSHOT_PREFLIGHT_MS } from "./config-store-environment-snapshot-rpc";
import { assertEnvironmentSnapshotFits } from "./config-store-snapshot-size";
import { type ExperimentDeps, syncExperimentConfigFromD1 } from "./experiment-handler-shared";
import { type ExperimentRow, json } from "./experiment-model";
import type { PreparedStart } from "./experiment-start";
import { type RunDecisionSpec, runCommitmentColumns } from "./experiment-start-decision-spec";
import { runSnapshotRow } from "./run-snapshot";
import { attemptRunSnapshot } from "./run-snapshot-delivery";

type StartActor =
  | { approval: ApprovalCommit }
  | { runId: string; actorId: string; startedAt: string; audit: AuditContext };

export async function commitExperimentStart(
  deps: ExperimentDeps,
  configStore: ConfigStoreAccess,
  scope: EnvScope,
  experiment: ExperimentRow,
  prepared: PreparedStart,
  input: {
    actor: StartActor;
    startReason: string | null;
    decisionSpec: RunDecisionSpec;
    preRegistrationJson: string | null;
  },
) {
  const source = input.actor;
  const { runId, actorId, startedAt } =
    "approval" in source
      ? {
          runId: source.approval.resultingResourceId,
          actorId: source.approval.reviewedBy,
          startedAt: source.approval.reviewedAt,
        }
      : source;
  const run = {
    id: runId,
    experimentId: experiment.id,
    controlVariantId: prepared.controlVariantId,
    targetingKeyField: experiment.targetingKeyField,
    targetingKeyType: experiment.targetingKeyType,
    activationMetricId: experiment.activationMetricId,
    salt: prepared.salt,
    allocation: json(prepared.allocation),
    variantSet: json(prepared.variantSet),
    targetingRules: json(prepared.targetingRules),
    confidenceLevel: experiment.confidenceLevel,
    ...runCommitmentColumns(input.decisionSpec, input.preRegistrationJson),
    decisionFamily: json(prepared.decisionFamily),
    guardrailDecisions: json(prepared.guardrailDecisions),
    metricVarianceConfig: json(prepared.metricVarianceConfig),
    configHash: prepared.configHash,
    startedAt,
    startReason: input.startReason,
    createdAt: startedAt,
    createdBy: actorId,
  };
  const snapshotPayload = json(runSnapshotRow(run, scope, prepared.metricQueryConfig, startedAt));
  await assertEnvironmentSnapshotFits(deps.repo, scope, (snapshot) => {
    const nextExperiment = {
      id: experiment.id,
      environmentId: scope.environmentId,
      flagId: experiment.flagId,
      targetingKey: experiment.targetingKeyField,
      targetingKeyType: experiment.targetingKeyType,
      status: "running" as const,
      liveRunId: run.id,
    };
    const nextRun = {
      id: run.id,
      experimentId: run.experimentId,
      salt: run.salt,
      allocation: prepared.allocation,
      variantSet: prepared.variantSet,
      targetingRules: prepared.targetingRules,
      configHash: run.configHash,
      startedAt: run.startedAt,
      runNumber: Number.MAX_SAFE_INTEGER,
    };
    return {
      ...snapshot,
      flags: snapshot.flags.map((flag) =>
        flag.id === experiment.flagId ? { ...flag, experimentId: experiment.id } : flag,
      ),
      experiments: [
        ...snapshot.experiments.filter((item) => item.id !== experiment.id),
        nextExperiment,
      ],
      runs: [...snapshot.runs.filter((item) => item.experimentId !== experiment.id), nextRun],
    };
  });
  await configStore.armEnvironmentSnapshotPublication?.({
    appId: scope.appId,
    environmentId: scope.environmentId,
    until: Date.now() + ENVIRONMENT_SNAPSHOT_PREFLIGHT_MS,
  });
  const committed = await deps.repo.experiments.startRun(scope, {
    expectedResetId: prepared.resetId,
    ...("approval" in source ? { approval: source.approval } : { audit: source.audit }),
    experimentId: experiment.id,
    flagId: experiment.flagId,
    expectedDraft: {
      draftAllocation: experiment.draftAllocation,
      draftSalt: experiment.draftSalt,
      draftTargetingRules: experiment.draftTargetingRules,
      draftSegmentIds: experiment.draftSegmentIds,
      defaultVariantId: run.controlVariantId,
      liveRunId: experiment.liveRunId,
      metricSnapshots: prepared.metricSnapshots,
      metrics: experiment.metrics,
      guardrailMetrics: experiment.guardrailMetrics,
      conversionWindowMs: experiment.conversionWindowMs,
    },
    run,
    snapshotPayload,
    endedAt: startedAt,
    updatedAt: startedAt,
    updatedBy: actorId,
  });
  if (!committed.ok) return committed;
  const [, runSnapshotShipped] = await Promise.all([
    syncExperimentConfigFromD1(configStore, scope, experiment.id),
    attemptRunSnapshot(
      deps.repo,
      deps.runSnapshotDelivery,
      { ...scope, experimentId: experiment.id, runId },
      () => Date.parse(nowIso(deps)),
    ),
  ]);
  return { ...committed, runSnapshotShipped };
}
