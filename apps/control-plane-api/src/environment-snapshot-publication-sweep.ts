import { createRepository, envScope } from "@splitch/db";
import {
  createWorkerFaultReporter,
  serializeFault,
  workerObservabilityWithWaitUntil,
} from "@splitch/observability/worker";
import { configWriterName } from "./config-store-environment-snapshot-rpc";
import type { ControlPlaneApiEnv } from "./env";
import { inProvisioningBatches } from "./flag-config-lifecycle";

const SWEEP_LIMIT = 50;

async function sweepEnvironmentSnapshotPublications(
  env: Pick<ControlPlaneApiEnv, "DB" | "CONFIG_STORE_WRITER">,
  scheduledTime: number,
) {
  const queue = createRepository(env.DB).environmentSnapshotPublications;
  const now = Math.floor(scheduledTime / 1_000);
  const due = await queue.listDue(now, SWEEP_LIMIT);
  await inProvisioningBatches(due, async ({ appId, environmentId, version }) => {
    try {
      await env.CONFIG_STORE_WRITER.getByName(
        configWriterName(appId, environmentId),
      ).readEnvironmentVersion({ appId, environmentId, recover: true });
    } catch (cause) {
      // Leave newer work due and move this failure behind other Environments.
      await queue.defer(envScope(appId, environmentId), version, now + 120);
      console.warn("environment_snapshot_publication_sweep_deferred", {
        appId,
        environmentId,
        fault: serializeFault(cause),
      });
    }
  });
}

export async function runEnvironmentSnapshotPublicationSweep(
  env: ControlPlaneApiEnv,
  event: ScheduledController,
  ctx: Pick<ExecutionContext, "waitUntil">,
) {
  try {
    await sweepEnvironmentSnapshotPublications(env, event.scheduledTime);
  } catch (cause) {
    createWorkerFaultReporter(env, workerObservabilityWithWaitUntil("control-plane-api", ctx))(
      "environment_snapshot_publication_sweep_failed",
      { cron: event.cron, fault: serializeFault(cause) },
    );
    throw new Error("environment_snapshot_publication_sweep_failed");
  }
}
