import {
  type Condition,
  type EnvironmentConfigSnapshot,
  MAX_CONFIG_SNAPSHOT_BYTES,
  type ResolvedTargetingRule,
  type TargetingRule,
  type Variant,
} from "@splitch/contracts";
import { appScope, type EnvScope, envScope, type Repository } from "@splitch/db";
import { renderError } from "@splitch/worker-runtime";
import {
  type BuildEvaluationSnapshotOptions,
  buildEvaluationEnvironmentSnapshot,
} from "./integration-snapshot";
import { requireResolvedTargetingRules, resolveTargetingRules } from "./targeting-rule-resolution";
import { environmentHasExpired } from "./temporary-environment-errors";

const SNAPSHOT_SIZE_MESSAGE =
  "Environment snapshot exceeds 20 MiB. Reduce the Flag, Variant, or Targeting Rule configuration in this Environment.";

const RESIZE_CODE = "ENVIRONMENT_SNAPSHOT_TOO_LARGE";
const utf8Encoder = new TextEncoder();

class EnvironmentSnapshotTooLargeError extends Error {
  constructor() {
    super(RESIZE_CODE);
    this.name = "EnvironmentSnapshotTooLargeError";
  }
}

export function isSnapshotSizeRefusal(cause: unknown): boolean {
  for (let depth = 0; depth < 6 && cause instanceof Error; depth++) {
    if (cause instanceof EnvironmentSnapshotTooLargeError || cause.message === RESIZE_CODE) {
      return true;
    }
    cause = cause.cause;
  }
  return false;
}

export function snapshotSizeError() {
  return {
    code: "VALIDATION_ERROR" as const,
    message: SNAPSHOT_SIZE_MESSAGE,
    details: { issues: [{ path: [], code: RESIZE_CODE, message: SNAPSHOT_SIZE_MESSAGE }] },
  };
}

export function renderSnapshotSizeError(requestId: string): Response {
  return renderError(snapshotSizeError(), { requestId });
}

export async function catchSnapshotSizeRefusal<T>(operation: () => Promise<T>) {
  try {
    return await operation();
  } catch (cause) {
    if (!isSnapshotSizeRefusal(cause)) throw cause;
    return { ok: false, reason: RESIZE_CODE, message: SNAPSHOT_SIZE_MESSAGE } as const;
  }
}

/**
 * Measure the exact serialized UTF-8 footprint of an Environment snapshot.
 * Reserves 1 byte per enabled Flag so a kill-switch disable (`true` -> `false`)
 * can always commit even when the Environment sits at the 20 MiB limit.
 */
export function measureEnvironmentSnapshotBytes(snapshot: EnvironmentConfigSnapshot): number {
  const bytes = utf8Encoder.encode(JSON.stringify(snapshot)).byteLength;
  let disableHeadroom = 0;
  for (const flag of snapshot.flags) {
    if (flag.enabled) disableHeadroom += 1;
  }
  return bytes + disableHeadroom;
}

export async function assertEnvironmentSnapshotFits(
  repo: Repository,
  scope: EnvScope,
  transform?: (snapshot: EnvironmentConfigSnapshot) => EnvironmentConfigSnapshot,
  options?: BuildEvaluationSnapshotOptions & { allowPureDisable?: boolean },
): Promise<void> {
  if (options?.allowPureDisable) return;
  const current = await buildEvaluationEnvironmentSnapshot(
    repo,
    scope,
    Number.MAX_SAFE_INTEGER,
    options,
  );
  const candidate = transform ? transform(current) : current;
  if (measureEnvironmentSnapshotBytes(candidate) > MAX_CONFIG_SNAPSHOT_BYTES) {
    throw new EnvironmentSnapshotTooLargeError();
  }
}

export async function assertAppEnvironmentsSnapshotFit(
  repo: Repository,
  appId: string,
  now: string,
  transform: (
    snapshot: EnvironmentConfigSnapshot,
    environmentId: string,
  ) => EnvironmentConfigSnapshot | null,
): Promise<void> {
  const environments = await repo.identity.listEnvironments(appScope(appId));
  for (const environment of environments) {
    if (environmentHasExpired(environment, now)) continue;
    const scope = envScope(appId, environment.id);
    const current = await buildEvaluationEnvironmentSnapshot(repo, scope, Number.MAX_SAFE_INTEGER);
    const candidate = transform(current, environment.id);
    if (candidate && measureEnvironmentSnapshotBytes(candidate) > MAX_CONFIG_SNAPSHOT_BYTES) {
      throw new EnvironmentSnapshotTooLargeError();
    }
  }
}

export interface SnapshotFlagConfigPatch {
  updatedAt: string;
  enabled?: boolean;
  availableVariantNames?: string;
  rollout?: string | null;
  targetingRules?: ResolvedTargetingRule[];
}

function applyFlagConfigPatchToSnapshot(
  snapshot: EnvironmentConfigSnapshot,
  flagId: string,
  patch: SnapshotFlagConfigPatch,
): EnvironmentConfigSnapshot {
  return {
    ...snapshot,
    flags: snapshot.flags.map((flag) =>
      flag.id === flagId ? patchSnapshotFlag(flag, patch) : flag,
    ),
  };
}

export function isPureDisablePatch(patch: {
  enabled?: boolean;
  availableVariantNames?: unknown;
  rollout?: unknown;
}): boolean {
  return (
    patch.enabled === false &&
    patch.availableVariantNames === undefined &&
    patch.rollout === undefined
  );
}

export function assertFlagConfigPatchSnapshotFits(
  repo: Repository,
  scope: EnvScope,
  flagId: string,
  patch: SnapshotFlagConfigPatch,
  options?: BuildEvaluationSnapshotOptions & { allowPureDisable?: boolean },
): Promise<void> {
  return assertEnvironmentSnapshotFits(
    repo,
    scope,
    (snapshot) => applyFlagConfigPatchToSnapshot(snapshot, flagId, patch),
    options,
  );
}

export async function assertPromotionSnapshotFits(
  repo: Repository,
  scope: EnvScope,
  flagId: string,
  patch: SnapshotFlagConfigPatch,
  targeting?: readonly TargetingRule[],
): Promise<void> {
  const resolvedRules = targeting
    ? requireResolvedTargetingRules(await resolveTargetingRules(repo, scope.appId, targeting))
    : undefined;
  await assertFlagConfigPatchSnapshotFits(
    repo,
    scope,
    flagId,
    resolvedRules ? { ...patch, targetingRules: resolvedRules } : patch,
    {
      allowPureDisable: !targeting && isPureDisablePatch(patch),
      ...(resolvedRules ? { replaceFlagRules: { flagId, rules: resolvedRules } } : {}),
    },
  );
}

export function assertFlagCreateSnapshotFits(
  repo: Repository,
  appId: string,
  now: string,
  flag: { id: string; key: string; defaultVariantId: string },
  variantRows: readonly {
    id: string;
    input: { name: string; value: unknown; description?: string };
  }[],
): Promise<void> {
  const variants: Variant[] = variantRows.map(({ id, input }) => ({
    id,
    name: input.name,
    value: input.value as Variant["value"],
    ...(input.description ? { description: input.description } : {}),
  }));
  return assertAppEnvironmentsSnapshotFit(repo, appId, now, (snapshot, environmentId) => ({
    ...snapshot,
    flags: [
      ...snapshot.flags,
      {
        id: flag.id,
        key: flag.key,
        environmentId,
        experimentId: null,
        enabled: false,
        defaultVariantId: flag.defaultVariantId,
        variants,
        availableVariantNames: [],
        targetingRules: [],
        rollout: null,
        updatedAt: now,
      },
    ],
  }));
}

export function assertVariantUpdateSnapshotFits(
  repo: Repository,
  appId: string,
  now: string,
  flagId: string,
  variantId: string,
  previousName: string,
  next: { name: string; value: Variant["value"]; description: string | null },
): Promise<void> {
  return assertAppEnvironmentsSnapshotFit(repo, appId, now, (snapshot) => {
    if (!snapshot.flags.some((flag) => flag.id === flagId)) return null;
    return {
      ...snapshot,
      flags: snapshot.flags.map((flag) =>
        flag.id === flagId ? replaceSnapshotVariant(flag, variantId, previousName, next) : flag,
      ),
    };
  });
}

function replaceSnapshotVariant(
  flag: EnvironmentConfigSnapshot["flags"][number],
  variantId: string,
  previousName: string,
  next: { name: string; value: Variant["value"]; description: string | null },
): EnvironmentConfigSnapshot["flags"][number] {
  return {
    ...flag,
    availableVariantNames: flag.availableVariantNames.map((name) =>
      name === previousName ? next.name : name,
    ),
    variants: flag.variants.map((candidate) =>
      candidate.id === variantId
        ? {
            id: candidate.id,
            name: next.name,
            value: next.value,
            ...(next.description ? { description: next.description } : {}),
          }
        : candidate,
    ),
  };
}

export function assertVariantCreateSnapshotFits(
  repo: Repository,
  appId: string,
  now: string,
  flagId: string,
  variant: Variant,
): Promise<void> {
  return assertAppEnvironmentsSnapshotFit(repo, appId, now, (snapshot) => {
    if (!snapshot.flags.some((flag) => flag.id === flagId)) return null;
    return {
      ...snapshot,
      flags: snapshot.flags.map((flag) =>
        flag.id === flagId ? { ...flag, variants: [...flag.variants, variant] } : flag,
      ),
    };
  });
}

function patchSnapshotFlag(
  flag: EnvironmentConfigSnapshot["flags"][number],
  patch: SnapshotFlagConfigPatch,
): EnvironmentConfigSnapshot["flags"][number] {
  const next = { ...flag, updatedAt: patch.updatedAt };
  if (patch.enabled !== undefined) next.enabled = patch.enabled;
  if (patch.availableVariantNames !== undefined) {
    next.availableVariantNames = JSON.parse(patch.availableVariantNames) as string[];
  }
  if (patch.rollout !== undefined) {
    next.rollout =
      patch.rollout === null ? null : (JSON.parse(patch.rollout) as typeof flag.rollout);
  }
  if (patch.targetingRules !== undefined) next.targetingRules = patch.targetingRules;
  return next;
}

export async function assertSegmentEnvironmentsSnapshotFit(
  repo: Repository,
  appId: string,
  environmentIds: readonly string[],
  now: string,
  segmentId: string,
  nextConditions: readonly Condition[],
): Promise<void> {
  const uniqueEnvironmentIds = [...new Set(environmentIds)];
  const override = new Map<string, readonly Condition[]>([[segmentId, nextConditions]]);
  for (const environmentId of uniqueEnvironmentIds) {
    const environment = await repo.identity.getEnvironment(appScope(appId), environmentId);
    if (!environment || environmentHasExpired(environment, now)) continue;
    await assertEnvironmentSnapshotFits(repo, envScope(appId, environmentId), undefined, {
      segmentConditionsOverride: override,
    });
  }
}
