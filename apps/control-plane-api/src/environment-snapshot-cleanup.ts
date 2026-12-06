import { appScope, createRepository, envScope, type Repository } from "@splitch/db";
import {
  createWorkerFaultReporter,
  serializeFault,
  workerObservabilityWithWaitUntil,
} from "@splitch/observability/worker";
import type { ConfigStoreDurableObjectNamespace } from "./config-store-access";
import type { ControlPlaneApiEnv } from "./env";

const BATCH_SIZE = 50;

export type SnapshotDeletionFilter = { appId: string; environmentId?: string };

export class EnvironmentSnapshotCleanupError extends Error {
  constructor(cause: unknown) {
    super("Environment snapshot cleanup is unavailable", { cause });
    this.name = "EnvironmentSnapshotCleanupError";
  }
}

/** Acknowledgement follows the scoped DO purge so crashes leave replayable work. */
export async function purgeDeletedEnvironmentSnapshots(
  repo: Repository,
  namespace: ConfigStoreDurableObjectNamespace,
  filter?: SnapshotDeletionFilter,
): Promise<void> {
  const queue = repo.environmentSnapshotDeletions;
  const rows = await deletionRows(queue, filter).catch((cause) => {
    throw new EnvironmentSnapshotCleanupError(cause);
  });
  const failures: unknown[] = [];
  for (const { appId, environmentId } of rows.slice(0, BATCH_SIZE)) {
    try {
      const complete = await namespace
        .getByName(`${appId}:${environmentId}`)
        .purgeDeletedEnvironmentSnapshot({ appId, environmentId });
      if (!complete) throw new Error("config-store: more Environment snapshots remain to purge");
      await queue.acknowledge(envScope(appId, environmentId));
    } catch (cause) {
      failures.push(cause);
      await queue.requeue(envScope(appId, environmentId)).catch((error) => failures.push(error));
    }
  }
  if (rows.length > BATCH_SIZE) failures.push(new Error("App has more snapshots to purge"));
  if (failures.length > 0) throw new EnvironmentSnapshotCleanupError(new AggregateError(failures));
}

function deletionRows(
  queue: Repository["environmentSnapshotDeletions"],
  filter: SnapshotDeletionFilter | undefined,
) {
  if (!filter) return queue.listDue(BATCH_SIZE);
  if (filter.environmentId)
    return queue.listForEnvironment(envScope(filter.appId, filter.environmentId));
  return queue.listForApp(appScope(filter.appId), BATCH_SIZE + 1);
}

export async function runEnvironmentSnapshotDeletion(
  env: ControlPlaneApiEnv,
  event: ScheduledController,
  ctx: Pick<ExecutionContext, "waitUntil">,
): Promise<void> {
  try {
    await purgeDeletedEnvironmentSnapshots(createRepository(env.DB), env.CONFIG_STORE_WRITER);
  } catch (error) {
    createWorkerFaultReporter(env, workerObservabilityWithWaitUntil("control-plane-api", ctx))(
      "environment_snapshot_deletion_failed",
      {
        service: "splitch-control-plane-api",
        job: "environment-snapshot-deletion",
        cron: event.cron,
        fault: serializeFault(error),
      },
    );
    throw new Error("environment_snapshot_deletion_failed");
  }
}
