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
