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
import { build } from "esbuild";
import { Miniflare, NoOpLog } from "miniflare";
import { expect, it } from "vitest";
import type { ConfigStoreWriter } from "./config-store";
import { ids, NOW, seedConfigGraph, startSeededExperiment } from "./config-store-fixture-data";

const scope = envScope(ids.appId, ids.environmentId);
const experiment = { ...scope, experimentId: ids.experimentId };
const run41 = ids.liveRunId;
const run42 = "run_42";
const token = "test-only-token";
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
    runtime = startRuntime(scripts, storage, rows, false);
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
});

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
  const started = await experiments.startRun(scope, {
    experimentId: ids.experimentId,
    flagId: ids.flagId,
    expectedDraft: draft,
    run: {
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
    },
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

async function expectIngestRefusal(
  runtime: Miniflare,
  changes: Partial<typeof exposure>,
  field: string,
) {
  const evaluation = await runtime.getWorker("evaluation");
  const result = await evaluation.fetch(
    "https://event-ingest.local/api/internal/reserved-exposures",
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-splitch-app-id": scope.appId,
        "x-splitch-environment-id": scope.environmentId,
      },
      body: JSON.stringify({ ...exposure, ...changes, reservedExposureAt: exposure.exposureAt }),
    },
  );
  expect(result.status).toBe(400);
  await expect(result.json()).resolves.toMatchObject({
    code: "VALIDATION_ERROR",
    details: { issues: [expect.objectContaining({ path: ["body", field] })] },
  });
}

async function makeScripts() {
  const [evaluation, controlPlane, ingest] = await Promise.all([
    bundle(`
      export { AssignmentStoreDurableObjectV2 } from "../../evaluation-api/src/assignment/assignment-store-do";
      export default { fetch(request, env) { return env.EVENT_INGEST.fetch(request); } };
    `),
    bundle(`
      export { ConfigStoreDurableObject } from "./config-store-do";
      export default { fetch() { return new Response(null, { status: 404 }); } };
    `),
    bundle(`
      export { EvaluationEntrypoint, IngestAdmissionGateDurableObject } from "../../event-ingest-api/src/index";
      export default { async queue(batch, env) {
        for (const message of batch.messages) {
          await env.RECORD_EXPOSURE.fetch("https://test.local/exposure", {
            method: "POST", body: JSON.stringify(message.body.row),
          });
        }
      } };
    `),
  ]);
  return { evaluation, controlPlane, ingest };
}

async function bundle(contents: string) {
  const result = await build({
    stdin: { contents, resolveDir: join(process.cwd(), "src") },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    conditions: ["production", "workerd", "worker"],
    keepNames: true,
    external: ["cloudflare:*", "node:*"],
  });
  const script = result.outputFiles[0]?.text;
  if (!script) throw new Error("Worker fixture bundle is empty");
  return script;
}

function startRuntime(
  scripts: Awaited<ReturnType<typeof makeScripts>>,
  storage: string,
  rows: Record<string, unknown>[],
  queueAvailable: boolean,
) {
  const worker = {
    modules: true,
    compatibilityDate: "2026-07-30",
    compatibilityFlags: ["nodejs_compat"],
  };
  const bindings = { SPLITCH_EVENT_INGEST_TOKEN: token };
  return new Miniflare({
    log: new NoOpLog(),
    handleRuntimeStdio(stdout, stderr) {
      stdout.resume();
      stderr.resume();
    },
    durableObjectsPersist: join(storage, "durable-objects"),
    d1Persist: join(storage, "d1"),
    kvPersist: join(storage, "kv"),
    workers: [
      {
        ...worker,
        name: "evaluation",
        script: scripts.evaluation,
        bindings,
        kvNamespaces: { ASSIGNMENTS_KV: "assignments" },
        durableObjects: { ASSIGNMENT_STORE_WRITER: "AssignmentStoreDurableObjectV2" },
        serviceBindings: { EVENT_INGEST: { name: "ingest", entrypoint: "EvaluationEntrypoint" } },
      },
      {
        ...worker,
        name: "control-plane",
        script: scripts.controlPlane,
        d1Databases: { DB: "control-plane" },
        kvNamespaces: { CONFIG_STORE: "config-store" },
        durableObjects: { CONFIG_STORE_WRITER: "ConfigStoreDurableObject" },
      },
      {
        ...worker,
        name: "ingest",
        script: scripts.ingest,
        bindings: { ...bindings, SPLITCH_PLATFORM_TARGET: "local" },
        kvNamespaces: { CONFIG_STORE: "config-store" },
        durableObjects: {
          CONFIG_STORE_WRITER: {
            className: "ConfigStoreDurableObject",
            scriptName: "control-plane",
          },
          INGEST_ADMISSION_GATE: { className: "IngestAdmissionGateDurableObject", useSQLite: true },
        },
        queueProducers: queueAvailable ? { RAW_EVENTS_QUEUE: "raw-events-test" } : {},
        queueConsumers: { "raw-events-test": { maxBatchSize: 1 } },
        serviceBindings: {
          async RECORD_EXPOSURE(request) {
            rows.push((await request.json()) as Record<string, unknown>);
            return new Response(null, { status: 204 });
          },
        },
      },
    ],
  });
}
