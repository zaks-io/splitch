import { type EnvScope, envScope } from "@splitch/db";
import { applyApprovedFlagConfig } from "./config-store-approved-write";
import {
  fenceTemporaryEnvironment,
  type TemporaryEnvironmentFenceInput,
  teardownTemporaryEnvironmentState,
} from "./config-store-environment-teardown";
import {
  type EnvironmentWriteFailure,
  type EnvironmentWriteScope,
  requireWritableEnvironment,
  runEnvironmentMutation,
} from "./config-store-expiry-fence";
import { catchConfigStoreFailure } from "./config-store-failure";
import { configPatchFreeze, targetingFreeze } from "./config-store-freeze";
import { promoteFlagConfig } from "./config-store-mutations";
import { previewSnapshotResult, previewTargetingRules } from "./config-store-preview";
import { makeConfigStoreRuntimeDeps } from "./config-store-runtime";
import {
  type ApplyApprovedFlagConfigInput,
  type ConfigStoreDeps,
  type ConfigStoreRuntimeDeps,
  type FlagConfigResult,
  type FlagConfigWriteResult,
  json,
  missingAvailableVariants,
  missingRuleVariantNames,
  type PatchFlagConfigInput,
  type PromoteFlagConfigInput,
  type PromoteFlagConfigResult,
  type ReplaceTargetingRulesInput,
  readFlagConfigPurgeTarget,
  readFlagSnapshot,
  responseFromSnapshot,
  type Snapshot,
} from "./config-store-shared";
import { buildSnapshotFromD1 } from "./config-store-snapshot-build";
import {
  deleteFlagConfigFromStore,
  type FlagConfigDeleteInput,
  type FlagConfigDeleteResult,
  type FlagConfigResyncInput,
  repairFlagConfigSnapshot,
} from "./config-store-snapshot-maintenance";
import { catchSnapshotSizeRefusal } from "./config-store-snapshot-size";
import {
  type ExperimentConfigSyncInput,
  resyncFlagConfig,
  syncExperimentConfig,
  writeFlagConfigSnapshot,
} from "./config-store-snapshot-write";
import { type SyncFlagConfigInput, syncFlagConfig } from "./config-store-sync";
import { replaceTargetingRules } from "./config-store-targeting-rules";
import { baselineIsUnresolvable, nextBaselineRollout } from "./flag-config-rollout";

export type { ConfigStoreDeps } from "./config-store-shared";

export interface ConfigStoreWriter {
  readFlagConfig(
    input: Omit<PatchFlagConfigInput, "actor" | "enabled" | "availableVariantNames">,
  ): Promise<
    | { ok: true; config: FlagConfigResult }
    | { ok: false; reason: "FLAG_NOT_FOUND" }
    | { ok: false; reason: "SEGMENT_NOT_FOUND"; missingSegmentIds: string[] }
  >;
  readFlagConfigPurgeTarget(
    input: Omit<PatchFlagConfigInput, "actor" | "enabled" | "availableVariantNames">,
  ): Promise<
    | { ok: true; experimentIds: string[] }
    | { ok: false; reason: "FLAG_NOT_FOUND" }
    | { ok: false; reason: "SEGMENT_NOT_FOUND"; missingSegmentIds: string[] }
  >;
  repairFlagConfigSnapshot(
    input: Omit<PatchFlagConfigInput, "actor" | "enabled" | "availableVariantNames">,
  ): Promise<
    | { ok: true; config: FlagConfigResult; snapshotRevision: number }
    | { ok: false; reason: "FLAG_NOT_FOUND" }
    | { ok: false; reason: "SEGMENT_NOT_FOUND"; missingSegmentIds: string[] }
    | EnvironmentWriteFailure
  >;
  writeFlagConfig(input: PatchFlagConfigInput): Promise<FlagConfigWriteResult>;
  replaceTargetingRules(input: ReplaceTargetingRulesInput): Promise<FlagConfigWriteResult>;
  promoteFlagConfig(input: PromoteFlagConfigInput): Promise<PromoteFlagConfigResult>;
  previewFlagConfig(input: PatchFlagConfigInput): Promise<FlagConfigWriteResult>;
  previewTargetingRules(input: ReplaceTargetingRulesInput): Promise<FlagConfigWriteResult>;
  previewPromotion(input: PromoteFlagConfigInput): Promise<PromoteFlagConfigResult>;
  applyApprovedFlagConfig(input: ApplyApprovedFlagConfigInput): Promise<FlagConfigWriteResult>;
  syncExperimentConfig(input: ExperimentConfigSyncInput): Promise<FlagConfigWriteResult>;
  /**
   * Rebuild one Environment's KV Flag snapshot from D1 without mutating D1.
   * Used after an app-scoped Variant catalog change (create/update/delete),
   * whose new values/names must reach the data plane's KV blob — the blob embeds
   * the full Variant catalog and is otherwise only rewritten on config writes.
   * `FLAG_NOT_FOUND` here means the Environment simply has no config for the Flag
   * (nothing to resync), not an error.
   */
  resyncFlagConfig(input: FlagConfigResyncInput): Promise<FlagConfigWriteResult>;
  syncFlagConfig(input: SyncFlagConfigInput): Promise<FlagConfigWriteResult>;
  fenceTemporaryEnvironment(
    input: TemporaryEnvironmentFenceInput,
  ): Promise<{ ok: true } | { ok: false; reason: "ENVIRONMENT_NOT_FOUND" }>;
  teardownTemporaryEnvironment(input: EnvironmentWriteScope): Promise<void>;
  /**
   * Idempotently remove one Environment's KV Flag snapshot and broadcast cache
   * invalidation. Safe to retry after D1 rows are already gone.
   */
  deleteFlagConfig(input: FlagConfigDeleteInput): Promise<FlagConfigDeleteResult>;
}

export function makeConfigStore(deps: ConfigStoreDeps): ConfigStoreWriter {
  const runtimeDeps = makeConfigStoreRuntimeDeps(deps);
  const mutate = <T>(input: EnvironmentWriteScope, operation: () => Promise<T>) =>
    runEnvironmentMutation(runtimeDeps, input, operation);
  const write = <T>(input: EnvironmentWriteScope, operation: () => Promise<T>) =>
    catchSnapshotSizeRefusal(() => mutate(input, operation));
  return {
    async readFlagConfig(input) {
      return catchConfigStoreFailure(runtimeDeps, async () => {
        const scope = envScope(input.appId, input.environmentId);
        const snapshot = await readFlagSnapshot(runtimeDeps, scope, input.flagId);
        if (!snapshot) return { ok: false as const, reason: "FLAG_NOT_FOUND" as const };
        return { ok: true as const, config: responseFromSnapshot(snapshot) };
      });
    },

    async readFlagConfigPurgeTarget(input) {
      return catchConfigStoreFailure(runtimeDeps, async () => {
        const scope = envScope(input.appId, input.environmentId);
        const target = await readFlagConfigPurgeTarget(runtimeDeps, scope, input.flagId);
        if (!target) return { ok: false as const, reason: "FLAG_NOT_FOUND" as const };
        return { ok: true as const, experimentIds: target.experimentIds };
      });
    },

    async repairFlagConfigSnapshot(input) {
      return mutate(input, () => repairFlagConfigSnapshot(runtimeDeps, input));
    },

    async writeFlagConfig(input) {
      return write(input, () => writeFlagConfig(runtimeDeps, input));
    },

    async replaceTargetingRules(input) {
      return write(input, () => replaceTargetingRules(runtimeDeps, input));
    },

    async promoteFlagConfig(input) {
      return write({ appId: input.appId, environmentId: input.targetEnvironmentId }, () =>
        promoteFlagConfig(runtimeDeps, input),
      );
    },

    async previewFlagConfig(input) {
      return mutate(input, () => previewFlagConfig(runtimeDeps, input));
    },

    async previewTargetingRules(input) {
      return mutate(input, () => previewTargetingRules(runtimeDeps, input));
    },

    async previewPromotion(input) {
      return mutate({ appId: input.appId, environmentId: input.targetEnvironmentId }, () =>
        promoteFlagConfig(runtimeDeps, { ...input, preview: true }),
      );
    },

    async applyApprovedFlagConfig(input) {
      return write(input, () => applyApprovedFlagConfig(runtimeDeps, input));
    },

    async syncExperimentConfig(input) {
      return mutate(input, () => syncExperimentConfig(runtimeDeps, input));
    },

    async resyncFlagConfig(input) {
      return write(input, async () => {
        const frozen = await targetingFreeze(runtimeDeps, input);
        if (frozen) return frozen;
        return resyncFlagConfig(runtimeDeps, input);
      });
    },

    async syncFlagConfig(input) {
      return write(input, () => syncFlagConfig(runtimeDeps, input));
    },

    async fenceTemporaryEnvironment(input) {
      return runtimeDeps.snapshotMutations.run(() => fenceTemporaryEnvironment(runtimeDeps, input));
    },

    async teardownTemporaryEnvironment(input) {
      return runtimeDeps.snapshotMutations.run(() =>
        teardownTemporaryEnvironmentState(runtimeDeps, input),
      );
    },

    async deleteFlagConfig(input) {
      return runtimeDeps.snapshotMutations.run(() => deleteFlagConfigFromStore(runtimeDeps, input));
    },
  };
}

async function writeFlagConfig(
  deps: ConfigStoreRuntimeDeps,
  input: PatchFlagConfigInput,
): Promise<FlagConfigWriteResult> {
  const frozen = await configPatchFreeze(deps, input);
  if (frozen) return frozen;

  const scope = envScope(input.appId, input.environmentId);
  const snapshot = await buildSnapshotFromD1(deps.repo, scope, input.flagId);
  if (!snapshot) return { ok: false, reason: "FLAG_NOT_FOUND" };

  const missingVariants = missingAvailableVariants(
    input.availableVariantNames,
    snapshot.flag.variants,
  );
  if (missingVariants.length > 0) {
    return { ok: false, reason: "VARIANT_NOT_AVAILABLE", missingVariants };
  }

  const missingRuleVariants = missingRuleVariantNames(
    snapshot.flag.targetingRules,
    snapshot.flag.variants,
    input.availableVariantNames ?? snapshot.flag.availableVariantNames,
  );
  if (missingRuleVariants.length > 0) {
    return { ok: false, reason: "VARIANT_NOT_AVAILABLE", missingVariants: missingRuleVariants };
  }

  // Both fields are checked against the state this write LANDS, not against the
  // patch: widening availability strands an existing baseline just as surely as
  // setting a baseline under an already-wide available set.
  const available = input.availableVariantNames ?? snapshot.flag.availableVariantNames;
  const rollout = input.rollout === undefined ? snapshot.flag.rollout : input.rollout;
  const defaultVariant = snapshot.flag.variants.find(
    (variant) => variant.id === snapshot.flag.defaultVariantId,
  );
  if (
    baselineIsUnresolvable(
      rollout,
      available,
      defaultVariant?.name,
      snapshot.flag.variants.map((variant) => variant.name),
    )
  ) {
    return { ok: false, reason: "ROLLOUT_AMBIGUOUS", availableVariantNames: available };
  }

  return commitFlagConfigPatch(deps, scope, input, snapshot);
}

async function previewFlagConfig(
  deps: ConfigStoreRuntimeDeps,
  input: PatchFlagConfigInput,
): Promise<FlagConfigWriteResult> {
  // The preview is what the Policy gate turns into an Approval Request, so it is
  // refused for the same reason the commit is: a proposal a live Run can never
  // let land must not exist for a reviewer to approve.
  const frozen = await configPatchFreeze(deps, input);
  if (frozen) return frozen;

  const scope = envScope(input.appId, input.environmentId);
  const snapshot = await buildSnapshotFromD1(deps.repo, scope, input.flagId);
  if (!snapshot) return { ok: false, reason: "FLAG_NOT_FOUND" };
  const validation = validateFlagConfigPatch(snapshot, input);
  if (validation) return validation;
  const rollout = nextBaselineRollout(
    snapshot.flag.rollout,
    input.rollout,
    input.approvalRolloutSalt ? () => input.approvalRolloutSalt as string : undefined,
  );
  return previewSnapshotResult(snapshot, {
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    ...(input.availableVariantNames !== undefined
      ? { availableVariantNames: input.availableVariantNames }
      : {}),
    ...(rollout !== undefined ? { rollout } : {}),
  });
}

function validateFlagConfigPatch(
  snapshot: Snapshot,
  input: PatchFlagConfigInput,
): Extract<FlagConfigWriteResult, { ok: false }> | null {
  const missingVariants = missingAvailableVariants(
    input.availableVariantNames,
    snapshot.flag.variants,
  );
  if (missingVariants.length > 0) {
    return { ok: false, reason: "VARIANT_NOT_AVAILABLE", missingVariants };
  }
  const available = input.availableVariantNames ?? snapshot.flag.availableVariantNames;
  const missingRuleVariants = missingRuleVariantNames(
    snapshot.flag.targetingRules,
    snapshot.flag.variants,
    available,
  );
  if (missingRuleVariants.length > 0) {
    return { ok: false, reason: "VARIANT_NOT_AVAILABLE", missingVariants: missingRuleVariants };
  }
  const rollout = input.rollout === undefined ? snapshot.flag.rollout : input.rollout;
  const defaultVariant = snapshot.flag.variants.find(
    (variant) => variant.id === snapshot.flag.defaultVariantId,
  );
  return baselineIsUnresolvable(
    rollout,
    available,
    defaultVariant?.name,
    snapshot.flag.variants.map((variant) => variant.name),
  )
    ? { ok: false, reason: "ROLLOUT_AMBIGUOUS", availableVariantNames: available }
    : null;
}

async function commitFlagConfigPatch(
  deps: ConfigStoreRuntimeDeps,
  scope: EnvScope,
  input: PatchFlagConfigInput,
  current: Snapshot,
): Promise<FlagConfigWriteResult> {
  // Resolved against the CURRENT stored rollout so an existing salt survives a
  // percentage change (see flag-config-rollout.ts); `undefined` leaves it alone.
  const rollout = nextBaselineRollout(current.flag.rollout, input.rollout);
  const patch = {
    ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    ...(input.availableVariantNames !== undefined
      ? { availableVariantNames: json(input.availableVariantNames) }
      : {}),
    ...(rollout !== undefined ? { rollout: rollout === null ? null : json(rollout) } : {}),
    updatedAt: input.approval?.reviewedAt ?? (deps.now?.() ?? new Date()).toISOString(),
    updatedBy: input.actor.ref,
    updatedVia: input.actor.via,
  };
  await requireWritableEnvironment(deps, scope);
  await deps.prepareEnvironmentSnapshot?.(scope);
  const updated = await deps.repo.flags.updateFlagConfig(
    scope,
    input.flagId,
    patch,
    input.approval,
  );
  if (!updated) return { ok: false, reason: "FLAG_NOT_FOUND" };
  return writeFlagConfigSnapshot(deps, scope, input.flagId);
}
