import { envScope, type Repository } from "@splitch/db";

/**
 * Temporarily drops `experiments_one_running_per_flag_unique` so a test can
 * seed legacy corrupted duplicate-running rows and prove application-level
 * fail-loud guards, then removes the synthetic rows and restores the index in
 * `finally` so later tests sharing the Miniflare D1 pool keep full DB protection.
 */
export async function withDisabledRunningFlagIndex<T>(
  d1: D1Database,
  cleanupSql: string,
  run: () => Promise<T>,
): Promise<T> {
  await d1.prepare("DROP INDEX IF EXISTS experiments_one_running_per_flag_unique").run();
  try {
    return await run();
  } finally {
    await d1.prepare(cleanupSql).run();
    await d1
      .prepare(
        "CREATE UNIQUE INDEX IF NOT EXISTS experiments_one_running_per_flag_unique ON experiments (app_id, environment_id, flag_id) WHERE status = 'running'",
      )
      .run();
  }
}

export async function seedDuplicateRunningExperiments(
  repo: Repository,
  appId: string,
  environmentId: string,
  flagId: string,
  nowIso: string,
): Promise<void> {
  const scope = envScope(appId, environmentId);
  for (const suffix of ["first", "second"]) {
    await repo.experiments.experiments.insert(scope, {
      id: `exp_hydration_duplicate_${suffix}`,
      appId,
      environmentId,
      key: `hydration-duplicate-${suffix}`,
      flagId,
      name: `Hydration duplicate ${suffix}`,
      status: "running",
      targetingKeyField: "userId",
      targetingKeyType: "user",
      metrics: "[]",
      guardrailMetrics: "[]",
      dimensions: "[]",
      createdAt: nowIso,
      updatedAt: nowIso,
    });
  }
}
