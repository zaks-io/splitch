import type { EnvironmentConfigSnapshot, Variant } from "@splitch/contracts";
import type { Repository } from "@splitch/db";
import { assertAppEnvironmentsSnapshotFit } from "./config-store-snapshot-size";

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

interface SnapshotVariantPatch {
  name?: string;
  value?: Variant["value"];
  description?: string | null;
}

export function assertVariantUpdateSnapshotFits(
  repo: Repository,
  appId: string,
  now: string,
  flagId: string,
  variantId: string,
  previousName: string,
  patch: SnapshotVariantPatch,
): Promise<void> {
  return assertAppEnvironmentsSnapshotFit(repo, appId, now, (snapshot) => {
    if (!snapshot.flags.some((flag) => flag.id === flagId)) return null;
    return {
      ...snapshot,
      flags: snapshot.flags.map((flag) =>
        flag.id === flagId ? replaceSnapshotVariant(flag, variantId, previousName, patch) : flag,
      ),
    };
  });
}

function replaceSnapshotVariant(
  flag: EnvironmentConfigSnapshot["flags"][number],
  variantId: string,
  previousName: string,
  patch: SnapshotVariantPatch,
): EnvironmentConfigSnapshot["flags"][number] {
  const name = patch.name;
  return {
    ...flag,
    availableVariantNames:
      name === undefined
        ? flag.availableVariantNames
        : flag.availableVariantNames.map((available) =>
            available === previousName ? name : available,
          ),
    variants: flag.variants.map((candidate) =>
      candidate.id === variantId ? patchSnapshotVariant(candidate, patch) : candidate,
    ),
  };
}

function patchSnapshotVariant(candidate: Variant, patch: SnapshotVariantPatch): Variant {
  const description = patch.description === undefined ? candidate.description : patch.description;
  return {
    id: candidate.id,
    name: patch.name ?? candidate.name,
    value: patch.value === undefined ? candidate.value : patch.value,
    ...(description ? { description } : {}),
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
