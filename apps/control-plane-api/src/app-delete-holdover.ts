/**
 * Control Plane orchestration for the durable App holdover deletion saga.
 *
 * @module
 */

import { appDeletionRetryActorHash, appScope } from "@splitch/db";
import { type HandlerArgs, renderError } from "@splitch/worker-runtime";
import { revokeEnvironmentCredentialsForAppDelete } from "./app-environment-credentials";
import {
  type AppEnvironmentDeps,
  appNotFound,
  type EnvironmentRow,
  nowIso,
} from "./app-environment-model";
import { EnvironmentExposureStatusCleanupError } from "./environment-exposure-status-cleanup";
import { EnvironmentSnapshotCleanupError } from "./environment-snapshot-cleanup";
import {
  type HoldoverWriteOutboxCleanup,
  HoldoverWriteOutboxCleanupError,
} from "./holdover-write-outbox-cleanup";
import { deleteAppPrivacyExports } from "./privacy-export-cleanup";

export function renderAppDeleteCleanupError(
  cause: unknown,
  requestId: string,
  appDeleted = false,
): Response | null {
  if (cause instanceof EnvironmentSnapshotCleanupError) {
    return renderError(
      {
        code: "SERVICE_UNAVAILABLE",
        message: cause.message,
        details: { retryAfterMs: 30_000, mutationCommitted: true },
      },
      { requestId },
    );
  }
  if (cause instanceof EnvironmentExposureStatusCleanupError) {
    return renderError(
      {
        code: "SERVICE_UNAVAILABLE",
        message: "Exposure status cleanup is unavailable",
        details: { retryAfterMs: 30_000, ...(appDeleted ? { mutationCommitted: true } : {}) },
      },
      { requestId },
    );
  }
  if (cause instanceof HoldoverWriteOutboxCleanupError) {
    return renderError(
      {
        code: "SERVICE_UNAVAILABLE",
        message: "Holdover write outbox cleanup is unavailable",
        details: { retryAfterMs: 30_000, ...(appDeleted ? { mutationCommitted: true } : {}) },
      },
      { requestId },
    );
  }
  return null;
}

export async function deleteAppRowsWithHoldoverSaga(
  deps: AppEnvironmentDeps,
  appId: string,
  organizationId: string,
  environments: readonly EnvironmentRow[],
  actorId: string,
  requestId: string,
): Promise<void> {
  const privacyExports = deps.privacyExports;
  const holdoverCleanup = deps.holdoverWriteOutboxCleanup;
  if (!holdoverCleanup) throw new Error("App delete requires holdover write outbox cleanup");
  const now = nowIso(deps);
  const saga = await deps.repo.identity.beginAppDeletionSaga({
    appId,
    generationId: crypto.randomUUID(),
    organizationId,
    actorId,
    deleteBeforeTs: now,
    now,
  });
  const activeSaga = requireActiveSaga(saga);
  const holdoverInput = {
    appId,
    actorId,
    orgId: organizationId,
    requestId,
    generationId: activeSaga.generationId,
    deleteBeforeTs: activeSaga.deleteBeforeTs,
  };
  await prepareAndCrossAppDeletionBoundary(
    deps,
    appId,
    environments,
    activeSaga,
    holdoverCleanup,
    holdoverInput,
  );
  await deps.configStore?.purgeDeletedEnvironmentSnapshots?.({ appId });
  await deletePrivacyExportsIfBound(privacyExports, appId);
  await holdoverCleanup.markD1Deleted(holdoverInput);
  await holdoverCleanup.finalize(holdoverInput);
  const cleanup = deps.exposureStatusCleanup;
  if (!cleanup) throw new Error("App delete requires Exposure status cleanup");
  await cleanup.delete({
    appId,
    actorId,
    orgId: organizationId,
    requestId,
  });
  await deps.repo.identity.completeAppDeletionSaga({
    appId,
    generationId: activeSaga.generationId,
    updatedAt: nowIso(deps),
  });
}

async function prepareAndCrossAppDeletionBoundary(
  deps: AppEnvironmentDeps,
  appId: string,
  environments: readonly EnvironmentRow[],
  saga: ReturnType<typeof requireActiveSaga>,
  cleanup: HoldoverWriteOutboxCleanup,
  input: Parameters<HoldoverWriteOutboxCleanup["prepare"]>[0],
): Promise<void> {
  try {
    await cleanup.prepare(input);
    for (const environment of environments) {
      await revokeEnvironmentCredentialsForAppDelete(deps, appId, environment.id);
    }
    await deps.repo.identity.deleteAppCascade(appScope(appId), {
      ...saga,
      updatedAt: nowIso(deps),
    });
  } catch (cause) {
    await recoverFailedAppDeletionBoundary(deps, appId, saga, cleanup, input, cause);
  }
}

async function recoverFailedAppDeletionBoundary(
  deps: AppEnvironmentDeps,
  appId: string,
  saga: ReturnType<typeof requireActiveSaga>,
  cleanup: HoldoverWriteOutboxCleanup,
  input: Parameters<HoldoverWriteOutboxCleanup["cancel"]>[0],
  cause: unknown,
): Promise<void> {
  const persisted = await deps.repo.identity.getAppDeletionSaga(appId);
  if (persisted?.phase === "d1_deleted" || persisted?.phase === "complete") return;
  if (persisted === null) {
    await cleanup.cancel(input);
    throw cause;
  }
  if (persisted.phase !== "started") {
    throw new Error("App deletion lost its durable D1 recovery record", { cause });
  }
  let cancelWon: boolean;
  try {
    cancelWon = await deps.repo.identity.cancelAppDeletionSaga({ appId, ...saga });
  } catch (cancelCause) {
    return recoverAfterAmbiguousCancel(deps, appId, cleanup, input, cause, cancelCause);
  }
  return recoverAfterCancelResult(deps, appId, cleanup, input, cause, cancelWon);
}

async function recoverAfterAmbiguousCancel(
  deps: AppEnvironmentDeps,
  appId: string,
  cleanup: HoldoverWriteOutboxCleanup,
  input: Parameters<HoldoverWriteOutboxCleanup["cancel"]>[0],
  cause: unknown,
  cancelCause: unknown,
): Promise<void> {
  const persisted = await deps.repo.identity.getAppDeletionSaga(appId);
  if (persisted === null) {
    await cleanup.cancel(input);
    throw cause;
  }
  if (persisted.phase === "d1_deleted" || persisted.phase === "complete") return;
  if (persisted.phase === "started") throw cancelCause;
  throw new Error("App deletion lost its durable D1 recovery record", { cause: cancelCause });
}

async function recoverAfterCancelResult(
  deps: AppEnvironmentDeps,
  appId: string,
  cleanup: HoldoverWriteOutboxCleanup,
  input: Parameters<HoldoverWriteOutboxCleanup["cancel"]>[0],
  cause: unknown,
  cancelWon: boolean,
): Promise<void> {
  if (cancelWon) {
    await cleanup.cancel(input);
    throw cause;
  }
  const raced = await deps.repo.identity.getAppDeletionSaga(appId);
  if (raced === null) {
    await cleanup.cancel(input);
    throw cause;
  }
  if (raced.phase !== "d1_deleted" && raced.phase !== "complete") {
    throw new Error("App deletion lost its durable D1 recovery record", { cause });
  }
}

/**
 * Public DELETE retry after the App row is gone: owner scopes resume pending
 * finalize (never cancel/rollback past the D1 boundary).
 */
export async function resumeHoldoverFinalizeAfterAppGone(
  deps: AppEnvironmentDeps,
  appId: string,
  principal: HandlerArgs<unknown>["principal"],
  requestId: string,
): Promise<Response> {
  const saga = await deps.repo.identity.getAppDeletionSaga(appId);
  if (!saga) return appNotFound(requestId);
  const actorMatches =
    saga.phase === "complete"
      ? saga.retryActorHash !== null
        ? saga.retryActorHash === (await appDeletionRetryActorHash(appId, principal.id))
        : saga.actorId === principal.id
      : saga.actorId === principal.id;
  if (!actorMatches || !principal.scopes.includes(`app:${appId}:owner`)) {
    return renderError(
      {
        code: "FORBIDDEN",
        message: "credential is not allowed to resume this App deletion",
        details: {},
      },
      { requestId },
    );
  }
  if (saga.phase === "started") {
    throw new HoldoverWriteOutboxCleanupError(
      "control-plane-api: App deletion has not crossed the irreversible boundary",
    );
  }
  if (saga.phase === "complete") {
    await deps.configStore?.purgeDeletedEnvironmentSnapshots?.({ appId });
    await deletePrivacyExportsIfBound(deps.privacyExports, appId);
    await deps.repo.identity.completeAppDeletionSaga({
      appId,
      generationId: saga.generationId,
      updatedAt: nowIso(deps),
    });
    return Response.json({ deleted: true });
  }
  const activeSaga = requireActiveSaga(saga);
  await deps.configStore?.purgeDeletedEnvironmentSnapshots?.({ appId });
  const privacyExports = deps.privacyExports;

  const holdoverCleanup = deps.holdoverWriteOutboxCleanup;
  if (!holdoverCleanup) throw new Error("App delete requires holdover write outbox cleanup");
  const holdoverInput = {
    appId,
    actorId: principal.id,
    orgId: activeSaga.organizationId,
    requestId,
    generationId: activeSaga.generationId,
  };
  await holdoverCleanup.markD1Deleted(holdoverInput);
  await holdoverCleanup.finalize(holdoverInput);
  await deletePrivacyExportsIfBound(privacyExports, appId);
  const cleanup = deps.exposureStatusCleanup;
  if (!cleanup) throw new Error("App delete requires Exposure status cleanup");
  await cleanup.delete(holdoverInput);
  await deps.repo.identity.completeAppDeletionSaga({
    appId,
    generationId: activeSaga.generationId,
    updatedAt: nowIso(deps),
  });
  return Response.json({ deleted: true });
}

async function deletePrivacyExportsIfBound(
  bucket: R2Bucket | undefined,
  appId: string,
): Promise<void> {
  if (bucket) await deleteAppPrivacyExports(bucket, appId);
}

function requireActiveSaga(saga: {
  readonly phase: string;
  readonly organizationId: string | null;
  readonly actorId: string | null;
  readonly deleteBeforeTs: string | null;
  readonly generationId: string;
}) {
  if (
    saga.phase === "complete" ||
    saga.organizationId === null ||
    saga.actorId === null ||
    saga.deleteBeforeTs === null
  ) {
    throw new Error("App deletion active recovery record is incomplete");
  }
  return {
    organizationId: saga.organizationId,
    actorId: saga.actorId,
    deleteBeforeTs: saga.deleteBeforeTs,
    generationId: saga.generationId,
  };
}
