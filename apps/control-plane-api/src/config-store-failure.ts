import type { DeltaNudge } from "@splitch/contracts";
import { serializeFault } from "@splitch/observability/worker";
import type { EnvironmentSnapshotScope } from "./config-store-environment-snapshot-rpc";
import { EnvironmentSnapshotPublicationTooLargeError } from "./config-store-snapshot-payload";
import { DeletedFlagConfigSnapshotError } from "./config-store-snapshot-revision";
import { EnvironmentSnapshotUnavailableError } from "./config-store-snapshot-source";
import type { ConfigStoreRuntimeDeps } from "./config-store-types";
import { SegmentNotFoundError } from "./targeting-rule-resolution";

export async function catchConfigStoreFailure<T>(
  deps: ConfigStoreRuntimeDeps,
  operation: () => Promise<T>,
) {
  try {
    return await operation();
  } catch (cause) {
    if (cause instanceof DeletedFlagConfigSnapshotError) {
      (deps.logger ?? console).error("config_store_deleted_snapshot_write_refused", {
        flagId: cause.flagId,
        cause: serializeFault(cause),
      });
      return { ok: false as const, reason: "FLAG_NOT_FOUND" as const };
    }
    if (cause instanceof SegmentNotFoundError) {
      return {
        ok: false as const,
        reason: "SEGMENT_NOT_FOUND" as const,
        missingSegmentIds: cause.missingSegmentIds,
      };
    }
    throw cause;
  }
}

// Called only once invalidation, retry persistence and alarm scheduling have succeeded.
export function reportDeferredSnapshotPublication(
  scope: EnvironmentSnapshotScope,
  nudge: DeltaNudge,
  cause: unknown,
): void {
  if (cause instanceof EnvironmentSnapshotPublicationTooLargeError) {
    console.warn("environment_snapshot_publication_too_large", scope, serializeFault(cause));
    return;
  }
  if (
    nudge.deleted ||
    cause instanceof EnvironmentSnapshotUnavailableError ||
    cause instanceof SegmentNotFoundError
  )
    throw cause;
  console.warn("environment_snapshot_publication_deferred", {
    ...scope,
    fault: serializeFault(cause),
  });
}
