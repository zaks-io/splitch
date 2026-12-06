import { expect, it } from "vitest";
import { RecordingKv, StaticSaltStore } from "./assignment-store-test-fixtures";
import type { HoldoverWriteAppInventoryNamespace } from "./holdover-write-app-inventory";
import { DurableHoldoverWriteAppInventoryClient } from "./holdover-write-app-inventory-client";
import { miniflareWithInventoryAndOutbox } from "./holdover-write-app-inventory-miniflare-fixture";
import { KvAssignmentStore } from "./kv-assignment-store";

it("reserves a first Exposure through the bundled App inventory and Entity writer", async () => {
  const worker = miniflareWithInventoryAndOutbox({ registerFailsRemaining: 0 });
  try {
    const namespace = (await worker.getDurableObjectNamespace(
      "HOLDOVER_WRITE_APP_INVENTORY",
    )) as unknown as HoldoverWriteAppInventoryNamespace;
    const inventory = new DurableHoldoverWriteAppInventoryClient(namespace);
    const exposure = {
      type: "exposure" as const,
      appId: "app-A",
      environmentId: "env-A",
      experimentId: "exp-A",
      idType: "user",
      targetingKeyHash: "v1:hash-entity-1",
      entityFamilyHash: "entity-family",
      runId: "run-A",
      variantName: "control",
      eventId: "event-A",
      dedupKey: "dedup-A",
      sourceId: "source-A",
      counterfactual: false,
      isHoldover: false as const,
      exposureAt: "2026-07-01T00:00:00Z",
      serverReceivedAt: "2026-07-01T00:00:00Z",
    };
    const input = {
      delivery: { exposure, evaluationId: "evaluation-A" },
      sourceCreatedAtMs: Date.parse(exposure.exposureAt),
    };
    const result = await inventory.reserveAssignment(exposure.appId, input);
    expect(result).toMatchObject({
      status: "reserved",
      owned: true,
      pending: true,
      receipt: expect.any(String),
      assignment: { runId: exposure.runId, variant: exposure.variantName },
    });
    // An Entity can be deleted and re-created between reservation and delivery.
    const store = new KvAssignmentStore(
      new RecordingKv(),
      {
        idFromName: (name) => namespace.idFromName(name),
        get: () => ({ fetch: async () => Response.json({ runId: "run-B", variant: "treatment" }) }),
      },
      new StaticSaltStore(),
      undefined,
      namespace,
    );
    await expect(store.commit(input)).resolves.toEqual({ status: "suppressed" });
  } finally {
    await worker.dispose();
  }
});
