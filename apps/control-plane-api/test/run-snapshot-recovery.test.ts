import { env } from "cloudflare:workers";
import { configSnapshotKey } from "@splitch/contracts";
import { appScope, createRepository, envScope } from "@splitch/db";
import { afterEach, expect, it, vi } from "vitest";
import { productionAppIdentityResetPurgers } from "../src/app-identity-reset-runtime";
import type { ControlPlaneApiEnv } from "../src/env";
import {
  configStoreAccess,
  createExperimentDraft,
  endRun,
  experimentFixture,
  makeExperimentRunHarness,
  type StartResponse,
  startExperiment,
} from "../src/experiment-run-test-fixture";
import { makeAppForRepo } from "../src/flag-definition-test-harness";
import type { RunSnapshotRow } from "../src/run-snapshot";
import { attemptRunSnapshot, retryRunSnapshots } from "../src/run-snapshot-delivery";
import { runControlPlaneScheduled } from "../src/scheduled";
import { seedEnvironment } from "../src/test-seeds";
import { makePoolBindings } from "./pool-bindings";

const ACK = { successful_rows: 1, quarantined_rows: 0 };
const transport = { apiUrl: "https://tinybird.test", token: "snapshot-token" };
const START = Date.parse("2026-07-02T12:00:00.000Z");
const MINUTE = 60_000;
const doors = ["direct", "approval"] as const;
type Door = (typeof doors)[number];
type DeliveryRow = { payload: string; attempt: number; due_at: string };
let dispose: (() => Promise<void>) | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  await dispose?.();
  dispose = undefined;
});

it.each(doors)(
  "recovers a lost Tinybird acknowledgment after %s Start and purges a deleted Environment snapshot in the same minute tick",
  async (door) => {
    const appends: string[] = [];
    const { ctx, fx, experiment, ref, requestBody, body } = await start(door, async (_, init) => {
      // The destination stored the bytes before the connection failed.
      appends.push(String(init?.body));
      throw new Error("connection closed after append");
    });
    const d1 = ctx.h.bindings.d1;
    const original = await deliveryRow(d1, ref.runId);
    expect(original).toMatchObject({ payload: appends[0], attempt: 1 });
    expect(JSON.parse(original.payload) as RunSnapshotRow).toMatchObject({
      run_id: ref.runId,
      snapshot_at: "2026-07-02T12:00:00.000Z",
      metric_query_config: expect.stringContaining("event_definition_signed_up"),
    });
    if (door === "direct") expect(body.runSnapshotShipped).toBe(false);
    else expect(body).toMatchObject({ approvalRequest: { status: "applied" } });

    const replay = await startExperiment(ctx, fx, experiment.id, requestBody);
    expect(replay.status).toBe(door === "direct" ? 409 : 200);
    expect(appends).toHaveLength(1);

    // Later edits to the Metric and to Run lifecycle must never change the payload.
    await d1
      .prepare("UPDATE metrics SET event_definition_id = ? WHERE id = ?")
      .bind("evd_edited_later", fx.metricId)
      .run();
    expect((await endRun(ctx, fx, ref.runId)).status).toBe(200);
    await d1
      .prepare("UPDATE control_plane_audit_events SET forwarded_at = ?")
      .bind(new Date(START).toISOString())
      .run();

    let now = START + MINUTE - 1;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const outbound = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(String(input)).toBe("https://tinybird.test/v0/events?name=run_snapshots&wait=true");
      appends.push(String(init?.body));
      return Response.json(ACK);
    });
    const tick = () => scheduledTick(d1, now);
    await tick();
    expect(outbound).not.toHaveBeenCalled();
    now = START + MINUTE;
    const { key, scope } = await queueDeletedEnvironmentSnapshot(d1, fx.appId);
    await tick();
    expect(appends).toEqual([original.payload, original.payload]);
    expect(await pendingDelivery(d1, ref.runId)).toBeNull();
    expect(await env.CONFIG_STORE.get(key)).toBeNull();

    const restarted = createRepository(d1);
    expect(await restarted.environmentSnapshotDeletions.listForEnvironment(scope)).toEqual([]);
    await expect(
      restarted.experiments.listRunsForExperiment(
        envScope(fx.appId, fx.environmentId),
        experiment.id,
      ),
    ).resolves.toMatchObject([{ id: ref.runId, status: "ended" }]);
    const reviews = await d1
      .prepare("SELECT id FROM approval_reviews WHERE app_id = ?")
      .bind(fx.appId)
      .all();
    expect(reviews.results).toHaveLength(door === "direct" ? 0 : 1);
    await Promise.all([tick(), tick()]);
    expect(outbound).toHaveBeenCalledOnce();
  },
);

it.each(doors)(
  "recovers an expired %s delivery lease and fences the older response",
  async (door) => {
    const { ctx, ref } = await start(door, async () => new Response(null, { status: 503 }));
    const d1 = ctx.h.bindings.d1;
    const original = await deliveryRow(d1, ref.runId);
    const entered = Promise.withResolvers<void>();
    const oldAck = Promise.withResolvers<Response>();
    const oldAttempt = attemptRunSnapshot(
      createRepository(d1),
      {
        ...transport,
        fetch: async (_, init) => {
          expect(init?.body).toBe(original.payload);
          entered.resolve();
          return oldAck.promise;
        },
      },
      ref,
      () => START + MINUTE,
    );
    try {
      await entered.promise;
      const leased = await deliveryRow(d1, ref.runId);
      expect(leased.attempt).toBe(2);
      const fetch = vi.fn<typeof globalThis.fetch>(async () => {
        // A successful status with no acknowledged row must leave the retry queued.
        return Response.json({});
      });
      const restart = (now: number) =>
        retryRunSnapshots(
          createRepository(d1),
          { ...transport, fetch, onFault: () => {} },
          () => now,
        );
      await restart(START + 2 * MINUTE - 1);
      expect(fetch).not.toHaveBeenCalled();
      await Promise.all([restart(START + 2 * MINUTE), restart(START + 2 * MINUTE)]);
      expect(fetch).toHaveBeenCalledOnce();
      expect(fetch.mock.calls[0]?.[1]?.body).toBe(original.payload);
      const next = await deliveryRow(d1, ref.runId);
      expect(next).toMatchObject({
        attempt: 3,
        payload: original.payload,
        due_at: new Date(START + 6 * MINUTE).toISOString(),
      });
      // The stale success cannot acknowledge the newer claim's failed attempt.
      oldAck.resolve(Response.json(ACK));
      expect(await oldAttempt).toBe(false);
      expect(await pendingDelivery(d1, ref.runId)).toEqual(next);
    } finally {
      oldAck.resolve(Response.json(ACK));
      await oldAttempt;
    }
  },
);

it("delivers the frozen payload after an abandoned lease and a prolonged Tinybird outage", async () => {
  const { ctx, ref } = await start("direct", async () => new Response(null, { status: 503 }));
  const d1 = ctx.h.bindings.d1;
  const original = await deliveryRow(d1, ref.runId);
  await d1
    .prepare("UPDATE run_snapshot_deliveries SET attempt = 11 WHERE run_id = ?")
    .bind(ref.runId)
    .run();
  const scope = envScope(ref.appId, ref.environmentId);
  const now = (minutes: number) => new Date(START + minutes * MINUTE).toISOString();
  await ctx.repo.runSnapshotDeliveries.claim(scope, ref.runId, now(1), now(2));
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json(ACK));
  const onFault = vi.fn();
  const tick = (minutes: number) =>
    retryRunSnapshots(
      createRepository(d1),
      { ...transport, fetch, onFault },
      () => START + minutes * MINUTE,
    );
  await tick(2);
  expect(onFault).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ attempt: 13 }),
    expect.any(Error),
  );
  expect(await pendingDelivery(d1, ref.runId)).toMatchObject({
    attempt: 13,
    due_at: now(62),
    payload: original.payload,
  });
  await tick(61);
  expect(fetch).toHaveBeenCalledTimes(1);
  await tick(62);
  expect(fetch.mock.calls.map(([, init]) => init?.body)).toEqual([
    original.payload,
    original.payload,
  ]);
  expect(await pendingDelivery(d1, ref.runId)).toBeNull();
});

it("deletes undelivered snapshots when a Run is hard-deleted", async () => {
  const { ctx, fx, ref } = await start("direct", async () => new Response(null, { status: 503 }));
  expect((await endRun(ctx, fx, ref.runId)).status).toBe(200);
  const d1 = ctx.h.bindings.d1;
  await d1.prepare("DELETE FROM runs WHERE id = ?").bind(ref.runId).run();
  expect(await pendingDelivery(d1, ref.runId)).toBeNull();
});

it("discards a claimed snapshot if App identity reset clears it before the append", async () => {
  const { ctx, ref } = await start("direct", async () => new Response(null, { status: 503 }));
  const d1 = ctx.h.bindings.d1;
  const reset = productionAppIdentityResetPurgers(
    {
      DB: d1,
      CREDENTIAL_STORE: ctx.h.bindings.credentialKv,
      CREDENTIAL_CACHE_WRITER: { getByName: () => ({ put: async () => {} }) },
    } as unknown as ControlPlaneApiEnv,
    "reset_run_snapshot_test",
  );
  const fetch = vi.fn();
  const shipped = await attemptRunSnapshot(
    createRepository(d1),
    {
      ...transport,
      fetch,
      leaseAppIdentity: async (appId) => {
        await reset.runs_and_credentials({
          appId,
          currentVersion: "v2",
          destroyedVersions: ["v1"],
        });
        return Date.now() + 10_000;
      },
    },
    ref,
    () => START + MINUTE,
  );
  expect(shipped).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
  expect(await pendingDelivery(d1, ref.runId)).toBeNull();
  await expect(
    ctx.repo.experiments.getRun(envScope(ref.appId, ref.environmentId), ref.runId),
  ).resolves.toMatchObject({ status: "ended", endReason: "identity_reset" });
});

async function start(door: Door, fetch: typeof globalThis.fetch) {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const ctx = await makeExperimentRunHarness(makePoolBindings);
  dispose = ctx.h.bindings.dispose;
  ctx.h.app = makeAppForRepo(
    ctx.h,
    ctx.repo,
    configStoreAccess(ctx.repo, ctx.h.bindings.kv),
    undefined,
    { ...transport, fetch },
  );
  const fx = await experimentFixture(ctx, door === "direct" ? "dev" : "prod");
  const experiment = await createExperimentDraft(ctx, fx, {
    key: "snapshot-recovery",
    allocation: { control: 50, treatment: 50 },
  });
  const requestBody = door === "direct" ? {} : { review: { action: "approve_and_apply" } };
  const response = await startExperiment(ctx, fx, experiment.id, requestBody);
  expect(response.status).toBe(200);
  const body = (await response.json()) as StartResponse;
  const ref = {
    appId: fx.appId,
    environmentId: fx.environmentId,
    experimentId: experiment.id,
    runId: body.run.id,
  };
  return { ctx, fx, experiment, ref, requestBody, body };
}

function pendingDelivery(d1: D1Database, runId: string) {
  return d1
    .prepare("SELECT payload, attempt, due_at FROM run_snapshot_deliveries WHERE run_id = ?")
    .bind(runId)
    .first<DeliveryRow>();
}

async function deliveryRow(d1: D1Database, runId: string) {
  const row = await pendingDelivery(d1, runId);
  if (!row) throw new Error("Expected the frozen Run Snapshot to remain in D1");
  return row;
}

async function queueDeletedEnvironmentSnapshot(d1: D1Database, appId: string) {
  const scope = envScope(appId, `env_${crypto.randomUUID()}`);
  await seedEnvironment(d1, { ...scope, key: scope.environmentId });
  const writer = env.CONFIG_STORE_WRITER.getByName(`${scope.appId}:${scope.environmentId}`);
  const version = await writer.readEnvironmentVersion(scope);
  const key = configSnapshotKey(scope.appId, scope.environmentId, version);
  expect(await env.CONFIG_STORE.get(key)).not.toBeNull();
  const repo = createRepository(d1);
  await repo.identity.deleteEnvironment(appScope(appId), scope.environmentId);
  expect(await repo.environmentSnapshotDeletions.listForEnvironment(scope)).toHaveLength(1);
  return { key, scope };
}

function scheduledTick(d1: D1Database, now: number) {
  const pending: Promise<unknown>[] = [];
  runControlPlaneScheduled(
    { scheduledTime: now, cron: "* * * * *" } as ScheduledController,
    {
      DB: d1,
      TINYBIRD_API_URL: transport.apiUrl,
      TINYBIRD_RUN_SNAPSHOT_TOKEN: transport.token,
      CONFIG_STORE_WRITER: env.CONFIG_STORE_WRITER,
    } as unknown as ControlPlaneApiEnv,
    { waitUntil: (promise) => pending.push(promise) } as unknown as ExecutionContext,
  );
  return Promise.all(pending);
}
