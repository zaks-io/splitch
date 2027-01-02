/**
 * The steps every App deletion still owes once its App row is gone. The original
 * request, an authorized retry, and the minute sweep all finish through here.
 *
 * @module
 */

import { type AppEnvironmentDeps, nowIso } from "./app-environment-model";
import { AppPrivacyExportCleanupError, deleteAppPrivacyExports } from "./privacy-export-cleanup";

export interface ActiveAppDeletion {
  readonly organizationId: string;
  readonly actorId: string;
  readonly deleteBeforeTs: string;
  readonly generationId: string;
}

export type AppDeletionCompletionDeps = Pick<
  AppEnvironmentDeps,
  | "repo"
  | "configStore"
  | "exposureStatusCleanup"
  | "holdoverWriteOutboxCleanup"
  | "privacyExports"
  | "nowIso"
>;

/** Every step is idempotent, so an interrupted completion restarts from the top. */
export async function completeAppDeletion(
  deps: AppDeletionCompletionDeps,
  appId: string,
  deletion: ActiveAppDeletion,
  caller: { readonly actorId: string; readonly requestId: string },
): Promise<void> {
  const holdoverCleanup = deps.holdoverWriteOutboxCleanup;
  if (!holdoverCleanup) throw new Error("App delete requires holdover write outbox cleanup");
  const exposureCleanup = deps.exposureStatusCleanup;
  if (!exposureCleanup) throw new Error("App delete requires Exposure status cleanup");
  const scope = { appId, orgId: deletion.organizationId, ...caller };
  const holdoverInput = {
    ...scope,
    generationId: deletion.generationId,
    deleteBeforeTs: deletion.deleteBeforeTs,
  };
  await purgeAppDeletionStores(deps, appId);
  await holdoverCleanup.markD1Deleted(holdoverInput);
  await holdoverCleanup.finalize(holdoverInput);
  await exposureCleanup.delete(scope);
  await deps.repo.identity.completeAppDeletionSaga({
    appId,
    generationId: deletion.generationId,
    updatedAt: nowIso(deps),
  });
}

export async function purgeAppDeletionStores(
  deps: Pick<AppDeletionCompletionDeps, "configStore" | "privacyExports">,
  appId: string,
): Promise<void> {
  await deps.configStore?.purgeDeletedEnvironmentSnapshots?.({ appId });
  if (!deps.privacyExports) return;
  try {
    await deleteAppPrivacyExports(deps.privacyExports, appId);
  } catch (cause) {
    throw new AppPrivacyExportCleanupError(cause);
  }
}

export function requireActiveAppDeletion(saga: {
  readonly phase: string;
  readonly organizationId: string | null;
  readonly actorId: string | null;
  readonly deleteBeforeTs: string | null;
  readonly generationId: string;
}): ActiveAppDeletion {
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
