import {
  type Condition,
  type ConfigSnapshot,
  type EnvironmentConfigSnapshot,
  ExperimentConfigKVSchema,
  FlagConfigKVSchema,
  parseOwnedEnvironmentSnapshot,
  type ResolvedTargetingRule,
  RunConfigKVSchema,
  type Variant,
} from "@splitch/contracts";
import { appScope, type EnvScope, type Repository } from "@splitch/db";
import { toTargetingRule } from "./config-store-snapshot-build";
import { parseStoredRollout } from "./flag-config-rollout";
import { requireResolvedTargetingRules, resolveTargetingRules } from "./targeting-rule-resolution";

export async function buildIntegrationSnapshot(
  repo: Repository,
  scope: EnvScope,
  environmentVersion: number,
): Promise<ConfigSnapshot> {
  return buildSnapshot(repo, scope, environmentVersion, false);
}

export interface BuildEvaluationSnapshotOptions {
  segmentConditionsOverride?: ReadonlyMap<string, readonly Condition[]>;
  /**
   * Substitute already-resolved rules for a Flag whose persisted targeting rows
   * are being replaced (for example, repairing a dangling Segment reference).
   */
  replaceFlagRules?: { flagId: string; rules: readonly ResolvedTargetingRule[] };
}

export function buildEvaluationEnvironmentSnapshot(
  repo: Repository,
  scope: EnvScope,
  environmentVersion: number,
  options?: BuildEvaluationSnapshotOptions,
): Promise<EnvironmentConfigSnapshot> {
  return buildSnapshot(repo, scope, environmentVersion, true, options);
}

async function buildSnapshot(
  repo: Repository,
  scope: EnvScope,
  environmentVersion: number,
  includeRunNumber: boolean,
  options?: BuildEvaluationSnapshotOptions,
): Promise<EnvironmentConfigSnapshot> {
  const emptySnapshot = () =>
    parseOwnedEnvironmentSnapshot({
      schemaVersion: 1,
      environmentVersion,
      appId: scope.appId,
      environmentId: scope.environmentId,
      flags: [],
      experiments: [],
      runs: [],
    });

  let flags: Awaited<ReturnType<Repository["flags"]["flags"]["findMany"]>>;
  let configs: Awaited<ReturnType<Repository["flags"]["listFlagConfigsByFlagIds"]>>;
  let flagIds: string[];
  let variantsByFlag: Awaited<ReturnType<Repository["flags"]["listVariantsForFlags"]>>;
  let targetingRows: Awaited<ReturnType<Repository["flags"]["listTargetingRulesByFlagIds"]>>;
  let experiments: Awaited<ReturnType<Repository["experiments"]["listRunningExperimentsForFlags"]>>;

  if (includeRunNumber) {
    configs = await repo.flags.flagConfigs.findMany(scope);
    if (configs.length === 0) return emptySnapshot();
    flagIds = configs.map((config) => config.flagId);
    [flags, variantsByFlag, targetingRows, experiments] = await Promise.all([
      repo.flags.listFlagsByIds(appScope(scope.appId), flagIds),
      repo.flags.listVariantsForFlags(appScope(scope.appId), flagIds),
      repo.flags.listTargetingRulesByFlagIds(scope, flagIds),
      repo.experiments.listRunningExperimentsForFlags(scope, flagIds),
    ]);
  } else {
    flags = await repo.flags.flags.findMany(appScope(scope.appId));
    if (flags.length === 0) return emptySnapshot();
    flagIds = flags.map((flag) => flag.id);
    [configs, variantsByFlag, targetingRows, experiments] = await Promise.all([
      repo.flags.listFlagConfigsByFlagIds(scope, flagIds),
      repo.flags.listVariantsForFlags(appScope(scope.appId), flagIds),
      repo.flags.listTargetingRulesByFlagIds(scope, flagIds),
      repo.experiments.listRunningExperimentsForFlags(scope, flagIds),
    ]);
  }
  const runs = await repo.experiments.listRunsByIds(
    scope,
    experiments.flatMap((experiment) => (experiment.liveRunId ? [experiment.liveRunId] : [])),
  );
  const replaceFlagRules = options?.replaceFlagRules;
  const rowsToResolve = replaceFlagRules
    ? targetingRows.filter((row) => row.flagId !== replaceFlagRules.flagId)
    : targetingRows;
  const resolvedRules = requireResolvedTargetingRules(
    await resolveTargetingRules(
      repo,
      scope.appId,
      rowsToResolve.map(toTargetingRule),
      options?.segmentConditionsOverride,
    ),
  );
  const configsByFlag = uniqueBy(configs, (config) => config.flagId, "Flag Configuration");
  const experimentsByFlag = uniqueBy(experiments, (experiment) => experiment.flagId, "Experiment");
  const runsById = uniqueBy(runs, (run) => run.id, "Experiment Run");
  const rulesByFlag = groupBy(resolvedRules, (rule) => rule.flagId);
  if (replaceFlagRules) {
    rulesByFlag.set(replaceFlagRules.flagId, [...replaceFlagRules.rules]);
  }

  const snapshotFlags = flags.flatMap((flag) => {
    const config = configsByFlag.get(flag.id);
    if (!config) return [];
    const experiment = experimentsByFlag.get(flag.id);
    const variants = (variantsByFlag.get(flag.id) ?? []).map((variant) => ({
      id: variant.id,
      name: variant.name,
      value: JSON.parse(variant.value) as Variant["value"],
      ...(variant.description ? { description: variant.description } : {}),
    }));
    return [
      FlagConfigKVSchema.parse({
        id: flag.id,
        key: flag.key,
        environmentId: scope.environmentId,
        experimentId: experiment?.id ?? null,
        enabled: config.enabled,
        defaultVariantId: required(config.defaultVariantId, "defaultVariantId"),
        variants,
        availableVariantNames: JSON.parse(config.availableVariantNames) as string[],
        targetingRules: rulesByFlag.get(flag.id) ?? [],
        rollout: parseStoredRollout(config.rollout),
        updatedAt: config.updatedAt,
      }),
    ];
  });
  const snapshotExperiments = flags.flatMap((flag) => {
    const experiment = experimentsByFlag.get(flag.id);
    if (!experiment || !configsByFlag.has(flag.id)) return [];
    return [
      ExperimentConfigKVSchema.parse({
        id: experiment.id,
        environmentId: scope.environmentId,
        flagId: experiment.flagId,
        targetingKey: experiment.targetingKeyField,
        targetingKeyType: experiment.targetingKeyType,
        status: experiment.status,
        liveRunId: experiment.liveRunId,
      }),
    ];
  });
  const snapshotRuns = snapshotExperiments.flatMap((experiment) => {
    if (!experiment.liveRunId) return [];
    const run = runsById.get(experiment.liveRunId);
    if (!run)
      throw new Error(
        `integration-snapshot: Experiment "${experiment.id}" points at missing Run "${experiment.liveRunId}"`,
      );
    return [
      {
        ...RunConfigKVSchema.parse({
          id: run.id,
          experimentId: run.experimentId,
          salt: run.salt,
          allocation: JSON.parse(run.allocation) as Record<string, number>,
          variantSet: JSON.parse(run.variantSet) as Variant[],
          targetingRules: JSON.parse(run.targetingRules) as ResolvedTargetingRule[],
          configHash: run.configHash,
          startedAt: run.startedAt,
        }),
        ...(includeRunNumber ? { runNumber: run.runNumber } : {}),
      },
    ];
  });
  return parseOwnedEnvironmentSnapshot({
    schemaVersion: 1,
    environmentVersion,
    appId: scope.appId,
    environmentId: scope.environmentId,
    flags: snapshotFlags,
    experiments: snapshotExperiments,
    runs: snapshotRuns,
  });
}

function uniqueBy<T>(
  values: readonly T[],
  key: (value: T) => string,
  label: string,
): Map<string, T> {
  const result = new Map<string, T>();
  for (const value of values) {
    const id = key(value);
    if (result.has(id)) throw new Error(`integration-snapshot: multiple ${label}s for "${id}"`);
    result.set(id, value);
  }
  return result;
}

function groupBy<T>(values: readonly T[], key: (value: T) => string): Map<string, T[]> {
  const result = new Map<string, T[]>();
  for (const value of values) {
    const id = key(value);
    const group = result.get(id);
    if (group) group.push(value);
    else result.set(id, [value]);
  }
  return result;
}

function required(value: string | null, field: string): string {
  if (!value) throw new Error(`integration-snapshot: missing ${field}`);
  return value;
}
