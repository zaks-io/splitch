import { appScope, envScope, type Repository } from "@splitch/db";
import { deleteEnvironmentCredentials } from "./app-environment-credentials";
import type { AppEnvironmentDeps } from "./app-environment-model";
import type { ConfigStoreAccess } from "./config-store-access";
import { randomHex } from "./credential-cache";
import { environmentHasExpired } from "./temporary-environment-errors";

export interface FlagConfigLifecycleDeps {
  repo: Repository;
  configStore?: ConfigStoreAccess;
  credentialStore?: KVNamespace;
  credentialCacheWriter?: AppEnvironmentDeps["credentialCacheWriter"];
  nowIso?: () => string;
}

interface InitialFlagConfigInput {
  appId: string;
  flagId: string;
  defaultVariantId: string;
}

interface FlagConfigPurgeFailure {
  environmentId: string;
  causes: readonly unknown[];
}

export interface FlagConfigPurgeTarget {
  environmentId: string;
  experimentIds: string[];
}

export class FlagConfigPurgeIncompleteError extends Error {
  readonly appId: string;
  readonly flagId: string;
  readonly flagKey: string;
  readonly environmentIds: readonly string[];
  readonly failures: readonly FlagConfigPurgeFailure[];
  readonly causes: readonly unknown[];

  constructor(
    appId: string,
    flagId: string,
    flagKey: string,
    failures: readonly FlagConfigPurgeFailure[],
  ) {
    const environmentIds = failures.map((failure) => failure.environmentId);
    const causes = failures.flatMap((failure) => failure.causes);
    const message = `flag-config lifecycle: KV purge incomplete for appId=${appId}, flagId=${flagId}, flagKey=${flagKey}; environmentIds=${JSON.stringify(environmentIds)}`;
    super(message, {
      cause: new AggregateError(causes, message),
    });
    this.name = "FlagConfigPurgeIncompleteError";
    this.appId = appId;
    this.flagId = flagId;
    this.flagKey = flagKey;
    this.environmentIds = environmentIds;
    this.failures = failures;
    this.causes = causes;
  }
}

const FLAG_CONFIG_PURGE_ATTEMPTS = 3;
// Workers allow six simultaneous outbound connections per invocation. Keep
// provisioning at that platform bound so large Apps improve in batches without
// creating an unbounded D1/Durable Object fan-out.
const FLAG_CONFIG_PROVISIONING_BATCH_SIZE = 6;

export async function initializeFlagConfigsForFlag(
  deps: FlagConfigLifecycleDeps,
  input: InitialFlagConfigInput,
): Promise<void> {
  const environments = await deps.repo.identity.listEnvironments(appScope(input.appId));
  await inProvisioningBatches(environments, (environment) => {
    if (environmentHasExpired(environment, deps.nowIso?.() ?? new Date().toISOString()))
      return Promise.resolve();
    return ensureInitialFlagConfig(
      deps,
      {
        appId: input.appId,
        environmentId: environment.id,
        flagId: input.flagId,
        defaultVariantId: input.defaultVariantId,
      },
      environment.expiresAt !== null,
    );
  });
}

export async function initializeFlagConfigsForEnvironment(
  deps: FlagConfigLifecycleDeps,
  appId: string,
  environmentId: string,
): Promise<void> {
  const flags = await deps.repo.flags.flags.findMany(appScope(appId));
  await inProvisioningBatches(flags, (flag) => {
    if (!flag.defaultVariantId) {
      throw new Error(
        `initializeFlagConfigsForEnvironment: flag ${flag.id} has no defaultVariantId`,
      );
    }
    return ensureInitialFlagConfig(deps, {
      appId,
      environmentId,
      flagId: flag.id,
      deferEnvironmentSnapshot: true,
      defaultVariantId: flag.defaultVariantId,
    });
  });
  if (flags.length) await deps.configStore?.refreshEnvironmentSnapshot?.(appId, environmentId);
}

export async function inProvisioningBatches<T>(
  values: readonly T[],
  provision: (value: T) => Promise<void>,
): Promise<void> {
  for (let start = 0; start < values.length; start += FLAG_CONFIG_PROVISIONING_BATCH_SIZE) {
    const settled = await Promise.allSettled(
      values
        .slice(start, start + FLAG_CONFIG_PROVISIONING_BATCH_SIZE)
        .map((value) => provision(value)),
    );
    const failures = settled.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length > 0) {
      throw new AggregateError(failures, "flag-config lifecycle: provisioning batch failed");
    }
  }
}

/**
 * The same purge with the Flag key supplied by the caller, for the path that
 * deletes the D1 rows first (an approved delete) and so cannot look the key up
 * afterwards.
 */
export async function purgeFlagConfigsKvForKey(
  deps: FlagConfigLifecycleDeps,
  appId: string,
  flagId: string,
  flagKey: string,
  targets: readonly FlagConfigPurgeTarget[],
): Promise<void> {
  const failures: FlagConfigPurgeFailure[] = [];
  for (const target of targets) {
    const causes: unknown[] = [];
    for (let attempt = 0; attempt < FLAG_CONFIG_PURGE_ATTEMPTS; attempt += 1) {
      try {
        await purgeFlagConfigKv(
          deps,
          appId,
          target.environmentId,
          flagId,
          flagKey,
          target.experimentIds,
        );
        break;
      } catch (cause) {
        causes.push(cause);
      }
    }
    if (causes.length === FLAG_CONFIG_PURGE_ATTEMPTS) {
      failures.push({ environmentId: target.environmentId, causes });
    }
  }
  if (failures.length > 0) {
    // In-request retries cannot guarantee cleanup after this request ends.
    // SPL-540 owns durable, resumable cleanup across requests.
    throw new FlagConfigPurgeIncompleteError(appId, flagId, flagKey, failures);
  }
}

export async function captureFlagConfigPurgeTargets(
  deps: FlagConfigLifecycleDeps,
  appId: string,
  flagId: string,
): Promise<FlagConfigPurgeTarget[]> {
  const environments = await deps.repo.identity.listEnvironments(appScope(appId));
  const configStore = deps.configStore;
  if (!configStore) {
    // An omitted Config Store means this runtime has no KV snapshots to purge.
    return environments.map((environment) => ({
      environmentId: environment.id,
      experimentIds: [],
    }));
  }
  const targets = await Promise.all(
    environments.map(async (environment) => {
      const result = await configStore
        .writerFor(appId, environment.id)
        .readFlagConfigPurgeTarget({ appId, environmentId: environment.id, flagId });
      if (!result.ok) {
        if (result.reason === "FLAG_NOT_FOUND") {
          return { environmentId: environment.id, experimentIds: [] };
        }
        throw new Error(
          `flag-config lifecycle: cannot capture purge target for flag ${flagId} in ${environment.id}`,
        );
      }
      return {
        environmentId: environment.id,
        experimentIds: result.experimentIds,
      };
    }),
  );
  return targets;
}

export async function deleteFlagD1Cascade(
  deps: FlagConfigLifecycleDeps,
  appId: string,
  flagId: string,
  codeRemoval: { state: "unknown" } | { state: "claimed"; reference: string } = {
    state: "unknown",
  },
): Promise<void> {
  const scope = appScope(appId);
  const environments = await deps.repo.identity.listEnvironments(scope);
  // Archived Experiment + Run purge lives inside deleteFlagCascade (same batch /
  // Approval guard) so a declined Review cannot destroy retained rows.
  // codeRemoval claim is written in that same batch as the deletion audit row.
  await deps.repo.flags.deleteFlagCascade(
    scope,
    flagId,
    environments.map((environment) => environment.id),
    { codeRemoval },
  );
}

async function removeFlagConfigsForEnvironment(
  deps: FlagConfigLifecycleDeps,
  appId: string,
  environmentId: string,
): Promise<void> {
  const scope = envScope(appId, environmentId);
  const configs = await deps.repo.flags.flagConfigs.findMany(scope);
  for (const config of configs) {
    const flag = await deps.repo.flags.getFlag(appScope(appId), config.flagId);
    if (!flag) continue;
    await removeFlagConfigAt(deps, appId, environmentId, config.flagId, flag.key);
  }
}

export async function rollbackCreatedEnvironment(
  deps: FlagConfigLifecycleDeps,
  appId: string,
  environmentId: string,
): Promise<void> {
  await removeFlagConfigsForEnvironment(deps, appId, environmentId);
  await deleteEnvironmentCredentials(deps, appId, environmentId);
  await deps.repo.identity.deleteEnvironment(appScope(appId), environmentId);
  // Deleting the Environment queues its snapshot for the minute sweep. Keep the creation error.
}

async function removeFlagConfigAt(
  deps: FlagConfigLifecycleDeps,
  appId: string,
  environmentId: string,
  flagId: string,
  flagKey: string,
): Promise<void> {
  const scope = envScope(appId, environmentId);
  await deps.repo.flags.removeTargetingRules(scope, flagId);
  await deps.repo.flags.removeFlagConfig(scope, flagId);
  await purgeFlagConfigKv(deps, appId, environmentId, flagId, flagKey, []);
}

async function ensureInitialFlagConfig(
  deps: FlagConfigLifecycleDeps,
  input: {
    appId: string;
    environmentId: string;
    flagId: string;
    defaultVariantId: string;
    deferEnvironmentSnapshot?: boolean;
  },
  skipExpired = false,
): Promise<void> {
  if (deps.configStore) {
    const result = await deps.configStore
      .writerFor(input.appId, input.environmentId)
      .resyncFlagConfig({
        appId: input.appId,
        environmentId: input.environmentId,
        flagId: input.flagId,
        initialConfig: { defaultVariantId: input.defaultVariantId },
        ...(input.deferEnvironmentSnapshot ? { deferEnvironmentSnapshot: true } : {}),
      });
    if (
      result.ok ||
      (skipExpired &&
        (result.reason === "ENVIRONMENT_EXPIRED" || result.reason === "ENVIRONMENT_NOT_FOUND"))
    )
      return;
    throw new Error(`flag-config lifecycle: provisioning refused: ${result.reason}`);
  }
  const scope = envScope(input.appId, input.environmentId);
  const now = deps.nowIso?.() ?? new Date().toISOString();
  await deps.repo.flags.ensureInitialFlagConfig(scope, {
    id: `flag_config_${randomHex(12)}`,
    flagId: input.flagId,
    enabled: false,
    availableVariantNames: JSON.stringify([]),
    defaultVariantId: input.defaultVariantId,
    createdAt: now,
    updatedAt: now,
  });
}

async function purgeFlagConfigKv(
  deps: FlagConfigLifecycleDeps,
  appId: string,
  environmentId: string,
  flagId: string,
  flagKey: string,
  experimentIds: readonly string[],
): Promise<void> {
  if (!deps.configStore) return;
  const result = await deps.configStore.writerFor(appId, environmentId).deleteFlagConfig({
    appId,
    environmentId,
    flagId,
    flagKey,
    experimentIds,
  });
  if (!result.ok) {
    throw new Error(
      `flag-config lifecycle: KV purge failed for flag ${flagId} in ${environmentId}`,
    );
  }
}
