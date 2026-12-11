import { assignmentWriterName } from "@splitch/contracts";
import type { HoldoverWriteAppDeletionCancelStep } from "./holdover-write-app-deletion-saga-cancel";
import type { HoldoverWriteAppDeletionFinalizeStep } from "./holdover-write-app-deletion-saga-finalize";
import type { HoldoverWriteOutboxNamespace } from "./holdover-write-outbox";
import { holdoverWriteOutboxName } from "./holdover-write-outbox-core";
import type { AssignmentWriterNamespace } from "./kv-assignment-store";

export async function resumeAppDeletionEntityAlarms(
  namespace: HoldoverWriteOutboxNamespace | undefined,
  step: HoldoverWriteAppDeletionCancelStep,
): Promise<void> {
  const response = await entityStub(namespace, step.appId, step.entity).fetch(
    "https://holdover-write-outbox.local/resume-alarms",
    { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
  );
  if (!response.ok) {
    throw new Error(`holdover write outbox /resume-alarms failed: HTTP ${String(response.status)}`);
  }
}

export async function purgeAppDeletionEntityOutbox(
  namespace: HoldoverWriteOutboxNamespace | undefined,
  step: HoldoverWriteAppDeletionFinalizeStep,
  writers: AssignmentWriterNamespace | undefined,
): Promise<void> {
  const response = await entityStub(namespace, step.appId, step.entity).fetch(
    "https://holdover-write-outbox.local/purge",
    { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
  );
  if (!response.ok) {
    throw new Error(`holdover write outbox /purge failed: HTTP ${String(response.status)}`);
  }
  if (!writers) throw new Error("ASSIGNMENT_STORE_WRITER is required for App deletion recovery");
  const identity = { appId: step.appId, ...step.entity };
  const writerResponse = await writers
    .get(writers.idFromName(assignmentWriterName(identity)))
    .fetch("https://assignment-store.local/delete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      // D1 deletion is permanent. Even a future-skewed winner must lose its projection.
      body: JSON.stringify({ ...identity, deleteBeforeTsMs: Number.MAX_VALUE }),
    });
  if (!writerResponse.ok) {
    throw new Error(`App deletion Assignment writer purge failed: HTTP ${writerResponse.status}`);
  }
}

function entityStub(
  namespace: HoldoverWriteOutboxNamespace | undefined,
  appId: string,
  entity: { readonly idType: string; readonly targetingKeyHash: string },
) {
  if (!namespace) throw new Error("HOLDOVER_WRITE_OUTBOX is required for App deletion recovery");
  return namespace.get(namespace.idFromName(holdoverWriteOutboxName({ appId, ...entity })));
}
