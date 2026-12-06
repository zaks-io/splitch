import type { DeltaNudge, VersionedDeltaNudge } from "@splitch/contracts";
import { serializeFault } from "@splitch/observability/worker";

export interface EnvironmentSnapshotScope {
  appId: string;
  environmentId: string;
}

export interface EnvironmentSnapshotRpc {
  armEnvironmentSnapshotPublication(
    input: EnvironmentSnapshotScope & { until: number },
  ): Promise<void>;
  readEnvironmentVersion(input: EnvironmentSnapshotScope & { recover?: true }): Promise<number>;
  readEnvironmentSnapshot(
    input: EnvironmentSnapshotScope & { version: number },
  ): Promise<ArrayBuffer | null>;
  purgeDeletedEnvironmentSnapshot(scope: EnvironmentSnapshotScope): Promise<boolean>;
  purgeEnvironmentSnapshotForIdentityReset(
    scope: EnvironmentSnapshotScope & { resetId: string },
  ): Promise<void>;
  releaseEnvironmentSnapshotAfterIdentityReset(
    scope: EnvironmentSnapshotScope & { resetId: string },
  ): Promise<void>;
}

export interface EnvironmentSnapshotAccess
  extends Pick<EnvironmentSnapshotRpc, "armEnvironmentSnapshotPublication"> {
  refreshEnvironmentSnapshot(appId: string, environmentId: string): Promise<void>;
}

export const ENVIRONMENT_SNAPSHOT_PREFLIGHT_MS = 30_000;

export function configWriterName(appId: string, environmentId: string): string {
  return `${appId}:${environmentId}`;
}

export function versionedEnvironmentNudge(
  scope: EnvironmentSnapshotScope,
  version: number,
  nudge?: DeltaNudge,
): VersionedDeltaNudge {
  return {
    ...(nudge ?? {
      type: "config.changed",
      entity: "environment",
      id: scope.environmentId,
      version,
    }),
    environmentVersion: version,
  };
}

export function durableEnvironmentSnapshotAccess(
  namespace: { getByName(name: string): EnvironmentSnapshotRpc },
  logger: Pick<Console, "warn">,
): EnvironmentSnapshotAccess {
  return {
    armEnvironmentSnapshotPublication(input) {
      return namespace
        .getByName(configWriterName(input.appId, input.environmentId))
        .armEnvironmentSnapshotPublication(input);
    },
    refreshEnvironmentSnapshot(appId, environmentId) {
      return refreshAfterFlagBatch(namespace, { appId, environmentId }, logger);
    },
  };
}

async function refreshAfterFlagBatch(
  namespace: { getByName(name: string): EnvironmentSnapshotRpc },
  scope: EnvironmentSnapshotScope,
  logger: Pick<Console, "warn">,
): Promise<void> {
  try {
    await namespace
      .getByName(configWriterName(scope.appId, scope.environmentId))
      .readEnvironmentVersion(scope);
  } catch (cause) {
    // Every deferred Flag write armed durable recovery before committing.
    logger.warn("environment_snapshot_refresh_deferred", {
      ...scope,
      fault: serializeFault(cause),
    });
  }
}
