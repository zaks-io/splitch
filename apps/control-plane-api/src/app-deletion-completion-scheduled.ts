import { type AppDeletionSagaRow, createRepository } from "@splitch/db";
import {
  createWorkerFaultReporter,
  serializeFault,
  workerEmitter,
  workerObservabilityWithWaitUntil,
} from "@splitch/observability/worker";
import {
  type AppDeletionCompletionDeps,
  completeAppDeletion,
  requireActiveAppDeletion,
} from "./app-deletion-completion";
import { durableConfigStoreAccess } from "./config-store-access";
import type { ControlPlaneApiEnv } from "./env";
import { createEnvironmentExposureStatusCleanup } from "./environment-exposure-status-cleanup";
import {
  createHoldoverWriteOutboxCleanup,
  HoldoverWriteOutboxDrainingError,
} from "./holdover-write-outbox-cleanup";

/** Leaves the request that crossed the D1 boundary time to finish its own cleanup. */
export const APP_DELETION_COMPLETION_DELAY_MS = 60_000;
/** A large App drains across several ticks; past this age an unfinished one is a fault. */
const EXPECTED_DRAIN_MS = 60 * 60_000;
const BATCH_SIZE = 5;
const service = "splitch-control-plane-api";
const job = "app-deletion-completion";

export async function runAppDeletionCompletion(
  env: ControlPlaneApiEnv,
  event: ScheduledController,
  ctx: Pick<ExecutionContext, "waitUntil">,
): Promise<void> {
  const observability = workerObservabilityWithWaitUntil("control-plane-api", ctx);
  const report = createWorkerFaultReporter(env, observability);
  const emitter = workerEmitter(env, observability);
  const repo = createRepository(env.DB);
  const deps: AppDeletionCompletionDeps = {
    repo,
    configStore: durableConfigStoreAccess(env.CONFIG_STORE_WRITER, env.CONFIG_STORE, { repo }),
    exposureStatusCleanup: createEnvironmentExposureStatusCleanup(env.ANALYSIS_API),
    holdoverWriteOutboxCleanup: createHoldoverWriteOutboxCleanup(env.EVALUATION_API),
    privacyExports: env.PRIVACY_EXPORTS,
  };
  let failed = false;
  const fail = (error: unknown, appId?: string) => {
    failed = true;
    report("app_deletion_completion_failed", {
      service,
      job,
      cron: event.cron,
      ...(appId ? { appId } : {}),
      fault: serializeFault(error),
    });
  };
  const complete = async (saga: AppDeletionSagaRow) => {
    try {
      await completeAppDeletion(deps, saga.appId, requireActiveAppDeletion(saga), {
        actorId: "system:app-deletion-completion",
        requestId: crypto.randomUUID(),
      });
      emitter.log("info", job, { service, job, cron: event.cron, appId: saga.appId, completed: 1 });
    } catch (error) {
      if (!stillDraining(error, saga, event.scheduledTime)) return fail(error, saga.appId);
      emitter.log("info", job, { service, job, cron: event.cron, appId: saga.appId, completed: 0 });
    }
  };
  try {
    const sagas = await repo.identity.claimUnfinishedAppDeletionSagas({
      now: new Date(event.scheduledTime).toISOString(),
      updatedBefore: new Date(event.scheduledTime - APP_DELETION_COMPLETION_DELAY_MS).toISOString(),
      limit: BATCH_SIZE,
    });
    await Promise.all(sagas.map(complete));
  } catch (error) {
    fail(error);
  }
  if (failed) throw new Error("app_deletion_completion_failed");
}

function stillDraining(error: unknown, saga: AppDeletionSagaRow, nowMs: number): boolean {
  return (
    error instanceof HoldoverWriteOutboxDrainingError &&
    nowMs - Date.parse(saga.createdAt) < EXPECTED_DRAIN_MS
  );
}
