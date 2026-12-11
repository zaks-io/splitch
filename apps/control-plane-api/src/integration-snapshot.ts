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
import {
  requireResolvedTargetingRules,
  resolveTargetingRules,
  resolveTargetingRulesWithSegments,
} from "./targeting-rule-resolution";

export async function buildIntegrationSnapshot(
  repo: Repository,
  scope: EnvScope,
  environmentVersion: number,
): Promise<ConfigSnapshot> {
  const app = appScope(scope.appId);
  const flags = await repo.flags.flags.findMany(app);
  if (flags.length === 0) return emptySnapshot(scope, environmentVersion);
  const flagIds = flags.map((flag) => flag.id);
  const [configs, variantsByFlag, targetingRows, experiments] = await Promise.all([
    repo.flags.listFlagConfigsByFlagIds(scope, flagIds),
    repo.flags.listVariantsForFlags(app, flagIds),
    repo.flags.listTargetingRulesByFlagIds(scope, flagIds),
    repo.experiments.listRunningExperimentsForFlags(scope, flagIds),
  ]);
  const runs = await repo.experiments.listRunsByIds(
    scope,
    experiments.flatMap((experiment) => (experiment.liveRunId ? [experiment.liveRunId] : [])),
  );
  const resolvedRules = requireResolvedTargetingRules(
    await resolveTargetingRules(repo, scope.appId, targetingRows.map(toTargetingRule)),
  );
  return buildSnapshot(
    { flags, configs, variantsByFlag, experiments, runs },
    scope,
    environmentVersion,
    groupBy(resolvedRules, (rule) => rule.flagId),
    false,
  );
}

export interface BuildEvaluationSnapshotOptions {
  initialFlagConfig?: SnapshotFlagConfig;
  segmentConditionsOverride?: ReadonlyMap<string, readonly Condition[]>;
  /**
   * Substitute already-resolved rules for a Flag whose persisted targeting rows
   * are being replaced (for example, repairing a dangling Segment reference).
   */
  replaceFlagRules?: { flagId: string; rules: readonly ResolvedTargetingRule[] };
}

export async function loadAppSnapshotInputs(repo: Repository, appId: string) {
  const scope = appScope(appId);
  const [flags, variantsByFlag, segments] = await Promise.all([
    repo.flags.flags.findMany(scope),
    repo.flags.listVariantsForApp(scope),
    repo.flags.segments.findMany(scope),
  ]);
  return {
    appId,
    flags,
    variantsByFlag,
    segmentsById: new Map(segments.map((segment) => [segment.id, segment])),
  };
}

type AppSnapshotInputs = Awaited<ReturnType<typeof loadAppSnapshotInputs>>;

export async function loadEnvironmentSnapshotInputs(
  repo: Repository,
  scope: EnvScope,
  loadApp: () => Promise<AppSnapshotInputs> = () => loadAppSnapshotInputs(repo, scope.appId),
  includeEmpty = false,
) {
  const configs = await repo.flags.flagConfigs.findMany(scope);
  if (configs.length === 0 && !includeEmpty) return null;

  const [appInputs, targetingRows, experiments] = await Promise.all([
    loadApp(),
    repo.flags.targetingRules.findMany(scope),
    repo.experiments.listRunningExperiments(scope),
  ]);
  if (appInputs.appId !== scope.appId) throw new Error("integration-snapshot: App scope mismatch");
  const liveRunIds = experiments.flatMap((experiment) =>
    experiment.liveRunId ? [experiment.liveRunId] : [],
  );
  const runs = liveRunIds.length > 0 ? await repo.experiments.listRunsByIds(scope, liveRunIds) : [];
  return { ...appInputs, configs, targetingRows, experiments, runs };
}

export async function buildEvaluationEnvironmentSnapshot(
  repo: Repository,
  scope: EnvScope,
  environmentVersion: number,
  app?: AppSnapshotInputs,
): Promise<EnvironmentConfigSnapshot> {
  return buildEvaluationSnapshotFromInputs(
    await loadEnvironmentSnapshotInputs(repo, scope, app ? async () => app : undefined),
    scope,
    environmentVersion,
  );
}

export function buildEvaluationSnapshotFromInputs(
  inputs: Awaited<ReturnType<typeof loadEnvironmentSnapshotInputs>>,
  scope: EnvScope,
  environmentVersion: number,
  options?: BuildEvaluationSnapshotOptions,
): EnvironmentConfigSnapshot {
  if (!inputs) return emptySnapshot(scope, environmentVersion);
  const { configs, targetingRows, segmentsById } = inputs;
  const initial = options?.initialFlagConfig;
  const candidateConfigs =
    initial && !configs.some((config) => config.flagId === initial.flagId)
      ? [...configs, initial]
      : configs;
  const configuredFlags = new Set(candidateConfigs.map((config) => config.flagId));
  const replaceFlagRules = options?.replaceFlagRules;
  const rowsToResolve = targetingRows.filter(
    (row) => configuredFlags.has(row.flagId) && row.flagId !== replaceFlagRules?.flagId,
  );
  const rules = requireResolvedTargetingRules(
    resolveTargetingRulesWithSegments(
      rowsToResolve.map(toTargetingRule),
      segmentsById,
      options?.segmentConditionsOverride,
    ),
  );
  const rulesByFlag = groupBy(rules, (rule) => rule.flagId);
  if (replaceFlagRules) {
    rulesByFlag.set(replaceFlagRules.flagId, [...replaceFlagRules.rules]);
  }
  return buildSnapshot(
    { ...inputs, configs: candidateConfigs },
    scope,
    environmentVersion,
    rulesByFlag,
    true,
  );
}

type SnapshotInputs = NonNullable<Awaited<ReturnType<typeof loadEnvironmentSnapshotInputs>>>;
type SnapshotFlagConfig = Pick<
  SnapshotInputs["configs"][number],
  "flagId" | "enabled" | "defaultVariantId" | "availableVariantNames" | "rollout" | "updatedAt"
>;

function buildSnapshot(
  {
    flags,
    configs,
    variantsByFlag,
    experiments,
    runs,
  }: Pick<SnapshotInputs, "flags" | "variantsByFlag" | "experiments" | "runs"> & {
    configs: SnapshotFlagConfig[];
  },
  scope: EnvScope,
  environmentVersion: number,
  rulesByFlag: Map<string, ResolvedTargetingRule[]>,
  includeRunNumber: boolean,
): EnvironmentConfigSnapshot {
  const configsByFlag = uniqueBy(configs, (config) => config.flagId, "Flag Configuration");
  const experimentsByFlag = uniqueBy(experiments, (experiment) => experiment.flagId, "Experiment");
  const runsById = uniqueBy(runs, (run) => run.id, "Experiment Run");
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
    ...snapshotIdentity(scope, environmentVersion),
    flags: snapshotFlags,
    experiments: snapshotExperiments,
    runs: snapshotRuns,
  });
}

function emptySnapshot(scope: EnvScope, environmentVersion: number) {
  return parseOwnedEnvironmentSnapshot({
    ...snapshotIdentity(scope, environmentVersion),
    flags: [],
    experiments: [],
    runs: [],
  });
}

function snapshotIdentity(scope: EnvScope, environmentVersion: number) {
  return {
    schemaVersion: 1,
    environmentVersion,
    appId: scope.appId,
    environmentId: scope.environmentId,
  };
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
