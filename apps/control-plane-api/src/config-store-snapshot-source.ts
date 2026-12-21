import { appScope, envScope, type Repository } from "@splitch/db";
import type { EvaluationFlagConfigRead, EvaluationFlagConfigSnapshot } from "./config-store-access";
import type { EnvironmentSnapshotScope } from "./config-store-environment-snapshot-rpc";
import { buildEvaluationSnapshotFromD1 } from "./config-store-snapshot-build";
import { buildEvaluationEnvironmentSnapshot } from "./integration-snapshot";

export async function readEvaluationFlagSnapshot(
  repo: Repository,
  input: EvaluationFlagConfigRead,
): Promise<EvaluationFlagConfigSnapshot | null> {
  const scope = envScope(input.appId, input.environmentId);
  const snapshot = await buildEvaluationSnapshotFromD1(repo, scope, input.flagKey);
  if (snapshot === null) return null;
  const { flag, experiment, run, runNumber, version } = snapshot;
  // Old Evaluation Workers read D1 on a Flag Configuration cache miss during rollout.
  if (
    run &&
    (await repo.environmentSnapshotPublications.hasPendingActivation(scope, run.experimentId))
  )
    throw new Error("config-store: Run Activation publication is pending");
  return { flag, experiment, run, runNumber, version };
}

export async function buildEnvironmentSnapshot(
  repo: Repository,
  input: EnvironmentSnapshotScope,
  version: number,
) {
  const scope = envScope(input.appId, input.environmentId);
  for (let attempt = 0; attempt < 3; attempt++) {
    const snapshot = await buildEvaluationEnvironmentSnapshot(repo, scope, version);
    const observed = await readSourceVersion(repo, input);
    if (observed === version) return snapshot;
    version = observed;
  }
  throw new Error("config-store: Environment changed while building its snapshot");
}

export class EnvironmentSnapshotUnavailableError extends Error {}

export async function readSourceVersion(repo: Repository, scope: EnvironmentSnapshotScope) {
  const environment = await repo.identity.getEnvironment(
    appScope(scope.appId),
    scope.environmentId,
  );
  if (
    !environment ||
    (environment.expiresAt !== null && !(Date.parse(environment.expiresAt) > Date.now()))
  )
    throw new EnvironmentSnapshotUnavailableError("config-store: Environment is unavailable");
  return environment.configVersion;
}
