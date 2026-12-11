import {
  type Condition,
  type EnvironmentConfigSnapshot,
  MAX_CONFIG_SNAPSHOT_BYTES,
  type ResolvedTargetingRule,
  type TargetingRule,
} from "@splitch/contracts";
import { appScope, type EnvScope, envScope, type Repository } from "@splitch/db";
import { renderError } from "@splitch/worker-runtime";
import {
  type BuildEvaluationSnapshotOptions,
  buildEvaluationSnapshotFromInputs,
  loadAppSnapshotInputs,
  loadEnvironmentSnapshotInputs,
} from "./integration-snapshot";
import {
  requireResolvedTargetingRules,
  resolveTargetingRules,
  SegmentNotFoundError,
} from "./targeting-rule-resolution";
import { environmentHasExpired } from "./temporary-environment-errors";

const SNAPSHOT_SIZE_MESSAGE =
  "Environment snapshot exceeds 20 MiB. Reduce the Flag, Variant, or Targeting Rule configuration in this Environment.";

const RESIZE_CODE = "ENVIRONMENT_SNAPSHOT_TOO_LARGE";
const PREFLIGHT_VERSION = Number.MAX_SAFE_INTEGER;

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
  const bytes = utf8ByteLength(JSON.stringify(snapshot));
  let disableHeadroom = 0;
  for (const flag of snapshot.flags) {
    if (flag.enabled) disableHeadroom += 1;
  }
  return bytes + disableHeadroom;
}

export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    else if (unit >= 0xd800 && unit <= 0xdbff && isLowSurrogate(value.charCodeAt(index + 1))) {
      bytes += 4;
      index += 1;
    } else bytes += 3;
  }
  return bytes;
}

function isLowSurrogate(unit: number): boolean {
  return unit >= 0xdc00 && unit <= 0xdfff;
}

function assertSnapshotSize(
  candidate: EnvironmentConfigSnapshot,
  current: EnvironmentConfigSnapshot | null,
): void {
  const candidateBytes = measureEnvironmentSnapshotBytes(candidate);
  if (
    candidateBytes > MAX_CONFIG_SNAPSHOT_BYTES &&
    (!current || candidateBytes > measureEnvironmentSnapshotBytes(current))
  ) {
    throw new EnvironmentSnapshotTooLargeError();
  }
}

type SnapshotTransform = (snapshot: EnvironmentConfigSnapshot) => EnvironmentConfigSnapshot | null;
type AppSnapshotInputs = Awaited<ReturnType<typeof loadAppSnapshotInputs>>;

export async function assertEnvironmentSnapshotFits(
  repo: Repository,
  scope: EnvScope,
  transform: SnapshotTransform,
  options?: BuildEvaluationSnapshotOptions & { allowPureDisable?: boolean },
): Promise<void> {
  if (!options?.allowPureDisable) await checkSnapshotFit(repo, scope, transform, options);
}

async function checkSnapshotFit(
  repo: Repository,
  scope: EnvScope,
  transform: SnapshotTransform,
  options?: BuildEvaluationSnapshotOptions,
  loadApp?: () => Promise<AppSnapshotInputs>,
): Promise<void> {
  const initial = options?.initialFlagConfig;
  const inputs = await loadEnvironmentSnapshotInputs(repo, scope, loadApp, initial !== undefined);
  let current: EnvironmentConfigSnapshot | null;
  try {
    current = buildEvaluationSnapshotFromInputs(inputs, scope, PREFLIGHT_VERSION);
  } catch (cause) {
    // A replacement can repair dangling Segment references, but has no comparable baseline.
    if (!options?.replaceFlagRules || !(cause instanceof SegmentNotFoundError)) throw cause;
    current = null;
  }
  const addingFlag = initial && !inputs?.configs.some((config) => config.flagId === initial.flagId);
  const base =
    current && !options?.segmentConditionsOverride && !addingFlag
      ? current
      : buildEvaluationSnapshotFromInputs(inputs, scope, PREFLIGHT_VERSION, options);
  const candidate = transform(base);
  if (candidate) assertSnapshotSize(candidate, current);
}

export async function assertAppEnvironmentsSnapshotFit(
  repo: Repository,
  appId: string,
  now: string,
  transform: (
    snapshot: EnvironmentConfigSnapshot,
    environmentId: string,
  ) => EnvironmentConfigSnapshot | null,
  segment?: { environmentIds: ReadonlySet<string>; options: BuildEvaluationSnapshotOptions },
): Promise<void> {
  const environments = (await repo.identity.listEnvironments(appScope(appId))).filter(
    (environment) =>
      !environmentHasExpired(environment, now) &&
      (!segment || segment.environmentIds.has(environment.id)),
  );
  if (environments.length === 0) return;
  let app: Promise<AppSnapshotInputs> | undefined;
  const loadApp = () => (app ??= loadAppSnapshotInputs(repo, appId));
  for (const { id } of environments) {
    await checkSnapshotFit(
      repo,
      envScope(appId, id),
      (snapshot) => transform(snapshot, id),
      segment?.options,
      loadApp,
    );
  }
}

export interface SnapshotFlagConfigPatch {
  updatedAt: string;
  enabled?: boolean;
  defaultVariantId?: string;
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

function patchSnapshotFlag(
  flag: EnvironmentConfigSnapshot["flags"][number],
  patch: SnapshotFlagConfigPatch,
): EnvironmentConfigSnapshot["flags"][number] {
  const next = { ...flag, updatedAt: patch.updatedAt };
  if (patch.enabled !== undefined) next.enabled = patch.enabled;
  if (patch.defaultVariantId !== undefined) next.defaultVariantId = patch.defaultVariantId;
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
  await assertAppEnvironmentsSnapshotFit(repo, appId, now, (snapshot) => snapshot, {
    environmentIds: new Set(environmentIds),
    options: { segmentConditionsOverride: new Map([[segmentId, nextConditions]]) },
  });
}
