import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  assignmentWriterName,
  experimentConfigKey,
  liveRunKey,
  runConfigKey,
} from "@splitch/contracts";
import { createRepository, envScope } from "@splitch/db";
import { applySchema, migrationStatements } from "@splitch/db/test-migrations";
import type { Miniflare } from "miniflare";
import { expect, it } from "vitest";
import type { ConfigStoreWriter } from "./config-store";
import { ids, NOW, seedConfigGraph, startSeededExperiment } from "./config-store-fixture-data";
import { makeScripts, startRuntime, token } from "./reserved-exposure-miniflare-fixture";
import { runSnapshotRow } from "./run-snapshot";

const scope = envScope(ids.appId, ids.environmentId);
const experiment = { ...scope, experimentId: ids.experimentId };
const run41 = ids.liveRunId;
const run42 = "run_42";
const exposure = {
  ...experiment,
  runId: run41,
  idType: "user",
  variantName: "control",
  type: "exposure",
  eventId: "reserved_event",
  dedupKey: "producer_test_key",
  targetingKeyHash: "v1:fixture-hash",
  entityFamilyHash: "v1:fixture-family-hash",
  sourceId: "test-source",
  exposureAt: NOW,
  serverReceivedAt: NOW,
};

it("delivers a retained first Exposure after the live Experiment changes Targeting Key type", async () => {
  const cache = "../../.wrangler";
  await mkdir(cache, { recursive: true });
  const storage = await mkdtemp(join(cache, "reserved-exposure-"));
  let runtime: Miniflare | undefined;
  const rows: Record<string, unknown>[] = [];
  try {
    const scripts = await makeScripts();
    runtime = startRuntime(scripts, storage, rows, false, false);
    const db = (await runtime.getD1Database("DB", "control-plane")) as unknown as D1Database;
    await applySchema(db, migrationStatements());
    await seedConfigGraph(db);
    await startSeededExperiment(db);
    await publishExperiment(runtime);

    const kv = await runtime.getKVNamespace("CONFIG_STORE", "control-plane");
    const retainedKey = runConfigKey(scope.appId, scope.environmentId, run41);
    const retained = await kv.get(retainedKey, "json");
    expect(retained).toMatchObject({ data: { id: run41, experimentId: ids.experimentId } });
    expect(retained).not.toHaveProperty("data.targetingKeyType");

    const reserved = await assignmentRequest(runtime, "reserve", {
      delivery: { exposure },
      sourceCreatedAtMs: Date.parse(NOW),
    });
    expect(reserved.status).toBe(200);
    const reservation = (await reserved.json()) as { receipt: string; pending: boolean };
    expect(reservation.pending).toBe(true);
    const delivery = { experimentId: ids.experimentId, receipt: reservation.receipt };
    expect((await assignmentRequest(runtime, "deliver", delivery)).status).toBe(503);

    await startWorkspaceRun(db, runtime);
    expect(await kv.get(retainedKey, "json")).toEqual(retained);
    expect(
      await kv.get(experimentConfigKey(scope.appId, scope.environmentId, ids.experimentId), "json"),
    ).toMatchObject({ data: { liveRunId: run42, targetingKeyType: "workspace" } });
    const delayed = await sendReservedExposure(runtime, {});
    expect(delayed.status).toBe(503);
    await expect(delayed.json()).resolves.toMatchObject({
      code: "SERVICE_UNAVAILABLE",
      message: "Run Targeting Key type is unavailable",
    });
    expect(rows).toHaveLength(0);
    await runtime.dispose();
    runtime = startRuntime(scripts, storage, rows, true);

    const replay = await assignmentRequest(runtime, "deliver", delivery);
    expect(replay.status).toBe(200);
    await expect(replay.json()).resolves.toEqual({ runId: run41, variant: "control" });
    await expectIngestRefusal(runtime, { idType: "workspace" }, "idType");
    await expectIngestRefusal(runtime, { variantName: "missing" }, "variantName");
    await expectIngestRefusal(runtime, { runId: run42 }, "idType");
    expect((await assignmentRequest(runtime, "deliver", delivery)).status).toBe(200);
    await expect
      .poll(() => rows)
      .toEqual([
        expect.objectContaining({
          app_id: scope.appId,
          environment_id: scope.environmentId,
          experiment_id: ids.experimentId,
          run_id: run41,
          id_type: "user",
          variant: "control",
          event_id: exposure.eventId,
          exposure_at: NOW,
        }),
      ]);
  } finally {
    await runtime?.dispose();
    await rm(storage, { recursive: true, force: true });
  }
}, 30_000);

async function startWorkspaceRun(db: D1Database, runtime: Miniflare) {
  const { experiments } = createRepository(db);
  const end = await experiments.endRun(scope, {
    experimentId: ids.experimentId,
    runId: run41,
    expectedLiveRunId: run41,
    endedAt: NOW,
    updatedAt: NOW,
  });
  if (!end.ok) throw new Error("Could not end the fixture Run");
  await publishExperiment(runtime);
  const kv = await runtime.getKVNamespace("CONFIG_STORE", "control-plane");
  expect(await kv.get(liveRunKey(scope.appId, scope.environmentId, ids.experimentId))).toBeNull();

  const draft = {
    draftAllocation: end.run.allocation,
    draftSalt: null,
    draftTargetingRules: null,
    draftSegmentIds: null,
    defaultVariantId: ids.controlVariantId,
    liveRunId: null,
  };
  const updated = await experiments.updateExperiment(
    scope,
    ids.experimentId,
    {
      ...draft,
      targetingKeyField: "workspaceId",
      targetingKeyType: "workspace",
    },
    null,
  );
  expect(updated?.targetingKeyType).toBe("workspace");
  const run = {
    ...end.run,
    id: run42,
    salt: "workspace-run-salt",
    configHash: "workspace-run-config",
    targetingKeyField: "workspaceId",
    targetingKeyType: "workspace",
    analysisVersion: "analysis-v2",
    plannedDurationDays: 7,
    startedAt: NOW,
    endedAt: null,
    createdAt: NOW,
  };
  const started = await experiments.startRun(scope, {
    experimentId: ids.experimentId,
    flagId: ids.flagId,
    expectedDraft: { ...draft, metricSnapshots: [] },
    run,
    expectedResetId: null,
    snapshotPayload: JSON.stringify(runSnapshotRow(run, scope, [], NOW)),
    endedAt: NOW,
    updatedAt: NOW,
  });
  expect(started.ok).toBe(true);
  await publishExperiment(runtime);
}

async function publishExperiment(runtime: Miniflare) {
  const namespace = await runtime.getDurableObjectNamespace("CONFIG_STORE_WRITER", "control-plane");
  const writer = namespace.getByName(`${scope.appId}:${scope.environmentId}`) as unknown as Pick<
    ConfigStoreWriter,
    "syncExperimentConfig"
  >;
  const result = await writer.syncExperimentConfig(experiment);
  expect(result.ok).toBe(true);
}

async function assignmentRequest(runtime: Miniflare, path: string, body: unknown) {
  const namespace = await runtime.getDurableObjectNamespace(
    "ASSIGNMENT_STORE_WRITER",
    "evaluation",
  );
  const writer = namespace.getByName(assignmentWriterName(exposure));
  return writer.fetch(`https://assignment-store.local/${path}`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

async function sendReservedExposure(runtime: Miniflare, changes: Partial<typeof exposure>) {
  const evaluation = await runtime.getWorker("evaluation");
  return evaluation.fetch("https://event-ingest.local/api/internal/reserved-exposures", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-splitch-app-id": scope.appId,
      "x-splitch-environment-id": scope.environmentId,
    },
    body: JSON.stringify({ ...exposure, ...changes, reservedExposureAt: exposure.exposureAt }),
  });
}

async function expectIngestRefusal(
  runtime: Miniflare,
  changes: Partial<typeof exposure>,
  field: string,
) {
  const result = await sendReservedExposure(runtime, changes);
  expect(result.status).toBe(400);
  await expect(result.json()).resolves.toMatchObject({
    code: "VALIDATION_ERROR",
    details: { issues: [expect.objectContaining({ path: ["body", field] })] },
  });
}
