import { serializeFault } from "@splitch/observability/worker";

export interface EnvironmentSnapshotScope {
  appId: string;
  environmentId: string;
}

export interface EnvironmentSnapshotRpc {
  readEnvironmentVersion(input: EnvironmentSnapshotScope): Promise<number>;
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

export function configWriterName(appId: string, environmentId: string): string {
  return `${appId}:${environmentId}`;
}

export async function refreshAfterFlagBatch(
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
