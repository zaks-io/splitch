import type { FlagConfigKV, TargetingRule } from "@splitch/contracts";
import type { EnvScope } from "@splitch/db";
import {
  buildEnvironmentSnapshot,
  EnvironmentSnapshotSizeError,
  encodeEnvironmentSnapshot,
} from "./config-store-environment-snapshot";
import type { ConfigStoreRuntimeDeps } from "./config-store-types";
import { parseStoredRollout } from "./flag-config-rollout";
import { requireResolvedTargetingRules, resolveTargetingRules } from "./targeting-rule-resolution";

interface FlagPatch {
  enabled?: boolean;
  availableVariantNames?: string;
  defaultVariantId?: string | null;
  rollout?: string | null;
  updatedAt?: string;
}

export async function checkFlagSnapshotSize(
  deps: ConfigStoreRuntimeDeps,
  scope: EnvScope,
  flagId: string,
  patch: FlagPatch,
  targeting?: TargetingRule[],
  initial?: { defaultVariantId: string },
) {
  if (!deps.publishEnvironmentSnapshot) return null;
  const snapshot = await buildEnvironmentSnapshot(deps.repo, scope);
  let flag = snapshot.flags.find((candidate) => candidate.id === flagId);
  if (!flag && initial) {
    flag = await initialFlag(deps, scope, flagId, initial);
    snapshot.flags.push(flag);
  }
  if (!flag) throw new Error("config-store: missing Flag Configuration during snapshot size check");
  applyFlagPatch(flag, patch);
  if (targeting !== undefined) {
    flag.targetingRules = requireResolvedTargetingRules(
      await resolveTargetingRules(deps.repo, scope.appId, targeting),
    );
  }
  // The D1 triggers may advance the version multiple times in a single write.
  try {
    encodeEnvironmentSnapshot({ ...snapshot, environmentVersion: Number.MAX_SAFE_INTEGER });
  } catch (cause) {
    if (!(cause instanceof EnvironmentSnapshotSizeError)) throw cause;
    return {
      ok: false as const,
      reason: "ENVIRONMENT_SNAPSHOT_TOO_LARGE" as const,
      message: cause.message,
    };
  }
  await deps.prepareEnvironmentSnapshot?.(scope);
  return null;
}

async function initialFlag(
  deps: ConfigStoreRuntimeDeps,
  scope: EnvScope,
  flagId: string,
  initial: { defaultVariantId: string },
): Promise<FlagConfigKV> {
  const inputs = await deps.repo.flags.readFlagSnapshotInputs(scope, flagId);
  if (!inputs) throw new Error("config-store: missing Flag during snapshot size check");
  return {
    id: flagId,
    key: inputs.flag.key,
    environmentId: scope.environmentId,
    enabled: false,
    availableVariantNames: [],
    defaultVariantId: initial.defaultVariantId,
    experimentId: null,
    rollout: null,
    targetingRules: [],
    updatedAt: inputs.flag.updatedAt,
    variants: inputs.variants.map(({ id, name, value, description }) => ({
      id,
      name,
      value: JSON.parse(value),
      ...(description ? { description } : {}),
    })),
  };
}

function applyFlagPatch(flag: FlagConfigKV, patch: FlagPatch): void {
  flag.enabled = patch.enabled ?? flag.enabled;
  flag.defaultVariantId = patch.defaultVariantId ?? flag.defaultVariantId;
  flag.updatedAt = patch.updatedAt ?? flag.updatedAt;
  if (patch.availableVariantNames !== undefined) {
    flag.availableVariantNames = JSON.parse(patch.availableVariantNames);
  }
  if (patch.rollout !== undefined) flag.rollout = parseStoredRollout(patch.rollout);
}
