import { ANALYSIS_V1_VERSION, CURRENT_ANALYSIS_VERSION } from "@splitch/contracts";
import { envScope } from "@splitch/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  configStoreAccess,
  createExperimentDraft,
  type ExperimentRunHarness,
  experimentFixture,
  makeExperimentRunHarness,
  patchExperiment,
  type StartResponse,
  startExperiment,
} from "../src/experiment-run-test-fixture";
import { errorBody, makeAppForRepo, NOW_ISO, request } from "../src/flag-definition-test-harness";
import type { RunSnapshotDelivery, RunSnapshotRow } from "../src/run-snapshot";
import { ensureMetricEventDefinition } from "./metric-event-definition-fixture";
import { makePoolBindings as makeLocalBindings } from "./pool-bindings";

const captures: Array<{ url: string; init?: RequestInit }> = [];
const disposers: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  captures.length = 0;
  await Promise.all(disposers.splice(0).map((dispose) => dispose()));
});

describe("mid-Run measurement snapshot concurrency, ordering, metric locking, and Start version", () => {
  it("serializes concurrent measurement PATCHes via CAS so the final snapshot keeps both edits", async () => {
    let interleaved = false;
    const ctx = await makeExperimentRunHarness(makeLocalBindings);
    let fx!: Awaited<ReturnType<typeof experimentFixture>>;
    let experimentId = "";
    const wrappedRepo = {
      ...ctx.repo,
      experiments: {
        ...ctx.repo.experiments,
        async updateExperiment(...args: Parameters<typeof ctx.repo.experiments.updateExperiment>) {
          if (!interleaved) {
            interleaved = true;
            const concurrent = await patchExperiment(ctx, fx, experimentId, {
              conversionWindowMs: 172_800_000,
            });
            expect(concurrent.status).toBe(200);
            expect(await concurrent.json()).toMatchObject({
              conversionWindowMs: 172_800_000,
              runSnapshotShipped: true,
            });
          }
          return ctx.repo.experiments.updateExperiment(...args);
        },
      },
    };
    ctx.h.app = makeAppForRepo(
      ctx.h,
      wrappedRepo,
      configStoreAccess(ctx.repo, ctx.h.bindings.kv),
      undefined,
      capturingDelivery(),
    );
    disposers.push(ctx.h.bindings.dispose);

    fx = await experimentFixture(ctx);
    const secondary = await createBinomialMetric(ctx, fx.appId, fx.jwt, {
      key: "concurrent-secondary",
      eventDefinitionId: "concurrent_secondary_event",
    });
    const experiment = await createExperimentDraft(ctx, fx, {
      key: "concurrent-measurement-edits",
      allocation: { control: 50, treatment: 50 },
      conversionWindowMs: 86_400_000,
    });
    experimentId = experiment.id;

    expect((await startExperiment(ctx, fx, experiment.id)).status).toBe(200);
    expect(captures).toHaveLength(1);

    // First request adds a secondary metric; before its D1 update lands,
    // beforeExperimentUpdate commits a concurrent conversionWindowMs edit.
    const metricEdit = await patchExperiment(ctx, fx, experiment.id, {
      metrics: [{ metricId: fx.metricId }, { metricId: secondary.id }],
    });
    expect(metricEdit.status).toBe(200);
    expect(await metricEdit.json()).toMatchObject({
      conversionWindowMs: 172_800_000,
      runSnapshotShipped: true,
    });

    // Both snapshots shipped, and the strictly newest snapshot_at holds BOTH edits.
    expect(captures).toHaveLength(3);
    const rows = captures.map((_, index) => capturedRow(index));
    const latest = [...rows].sort(
      (a, b) => Date.parse(b.snapshot_at) - Date.parse(a.snapshot_at),
    )[0];
    expect(latest).toBeDefined();
    expect(Date.parse(latest?.snapshot_at ?? "")).toBeGreaterThan(
      Date.parse(rows[1]?.snapshot_at ?? ""),
    );
    expect(JSON.parse(latest?.metric_query_config ?? "[]")).toEqual([
      expect.objectContaining({ metric_id: fx.metricId, window_duration_ms: 172_800_000 }),
      expect.objectContaining({ metric_id: secondary.id, window_duration_ms: 172_800_000 }),
    ]);
  });

  it("stamps Start's Run Snapshot at run.startedAt so delayed KV sync cannot supersede a measurement edit", async () => {
    let clock = "2026-07-02T12:00:00.000Z";
    const ctx = await makeExperimentRunHarness(makeLocalBindings);
    ctx.h.nowIso = () => clock;
    let fx!: Awaited<ReturnType<typeof experimentFixture>>;
    let experimentId = "";
    let interleaved = false;
    const baseStore = configStoreAccess(ctx.repo, ctx.h.bindings.kv);
    const interleavedStore = {
      ...baseStore,
      writerFor(appId: string, environmentId: string) {
        const writer = baseStore.writerFor(appId, environmentId);
        return {
          ...writer,
          async syncExperimentConfig(input: Parameters<typeof writer.syncExperimentConfig>[0]) {
            const result = await writer.syncExperimentConfig(input);
            if (!interleaved && experimentId && input.experimentId === experimentId) {
              interleaved = true;
              // Mid-Run measurement PATCH lands after Start committed in D1 (12:00:00Z),
              // then Start's KV sync finishes later at 12:00:05Z before shipping Start's snapshot.
              clock = "2026-07-02T12:00:01.000Z";
              const patched = await patchExperiment(ctx, fx, experimentId, {
                conversionWindowMs: 172_800_000,
              });
              expect(patched.status).toBe(200);
              clock = "2026-07-02T12:00:05.000Z";
            }
            return result;
          },
        };
      },
    };
    ctx.h.app = makeAppForRepo(ctx.h, ctx.repo, interleavedStore, undefined, capturingDelivery());
    disposers.push(ctx.h.bindings.dispose);

    fx = await experimentFixture(ctx);
    const experiment = await createExperimentDraft(ctx, fx, {
      key: "delayed-start-snapshot",
      allocation: { control: 50, treatment: 50 },
      conversionWindowMs: 86_400_000,
    });
    experimentId = experiment.id;

    clock = "2026-07-02T12:00:00.000Z";
    const started = await startExperiment(ctx, fx, experiment.id);
    expect(started.status).toBe(200);
    const { run } = (await started.json()) as StartResponse;
    expect(captures).toHaveLength(2);

    // Measurement PATCH shipped first (12:00:01Z); Start's delayed snapshot shipped second
    // at 12:00:05Z wall clock, yet stamped with run.startedAt (12:00:00Z) so it cannot win.
    const editRow = capturedRow(0);
    const startRow = capturedRow(1);
    expect(editRow.snapshot_at).toBe("2026-07-02T12:00:01.000Z");
    expect(startRow.snapshot_at).toBe("2026-07-02T12:00:00.000Z");
    expect(startRow.snapshot_at).toBe(run.startedAt);
    const latest = [editRow, startRow].sort(
      (a, b) => Date.parse(b.snapshot_at) - Date.parse(a.snapshot_at),
    )[0];
    expect(JSON.parse(latest?.metric_query_config ?? "[]")).toEqual([
      expect.objectContaining({ metric_id: fx.metricId, window_duration_ms: 172_800_000 }),
    ]);
  });

  it("locks Ratio operand Metrics and removed Start-locked Metrics while a Run is live", async () => {
    const ctx = await makeExperimentRunHarness(makeLocalBindings);
    ctx.h.app = makeAppForRepo(
      ctx.h,
      ctx.repo,
      configStoreAccess(ctx.repo, ctx.h.bindings.kv),
      undefined,
      capturingDelivery(),
    );
    disposers.push(ctx.h.bindings.dispose);

    const fx = await experimentFixture(ctx);
    const numerator = await createBinomialMetric(ctx, fx.appId, fx.jwt, {
      key: "ratio-num",
      eventDefinitionId: "ratio_num_event",
    });
    const denominator = await createBinomialMetric(ctx, fx.appId, fx.jwt, {
      key: "ratio-den",
      eventDefinitionId: "ratio_den_event",
    });
    const ratioRes = await request(ctx.h, "POST", `/apps/${fx.appId}/metrics`, fx.jwt, {
      appId: fx.appId,
      key: "ratio-goal",
      name: "Ratio Goal",
      kind: "ratio",
      numerator: { metricId: numerator.id },
      denominator: { metricId: denominator.id },
    });
    expect(ratioRes.status).toBe(200);
    const ratio = (await ratioRes.json()) as { id: string };

    const experiment = await createExperimentDraft(ctx, fx, {
      key: "ratio-operand-lock",
      allocation: { control: 50, treatment: 50 },
      metrics: [{ metricId: ratio.id }],
    });
    expect((await startExperiment(ctx, fx, experiment.id)).status).toBe(200);

    // Numerator is not directly attached to the Experiment, yet PATCH and DELETE must refuse.
    const patchNum = await request(
      ctx.h,
      "PATCH",
      `/apps/${fx.appId}/metrics/${numerator.id}`,
      fx.jwt,
      {
        name: "Mutated numerator",
      },
    );
    expect(patchNum.status).toBe(409);
    expect((await errorBody(patchNum)).code).toBe("DECISION_LOCKED");

    const deleteNum = await request(
      ctx.h,
      "DELETE",
      `/apps/${fx.appId}/metrics/${numerator.id}`,
      fx.jwt,
    );
    expect(deleteNum.status).toBe(409);
    expect((await errorBody(deleteNum)).code).toBe("EXPERIMENT_RUNNING");

    // Removing the locked Ratio Metric from experiment.metrics still leaves both ratio & numerator locked.
    const dropFromDraft = await patchExperiment(ctx, fx, experiment.id, { metrics: [] });
    expect(dropFromDraft.status).toBe(200);

    const patchAfterDrop = await request(
      ctx.h,
      "PATCH",
      `/apps/${fx.appId}/metrics/${numerator.id}`,
      fx.jwt,
      { name: "Mutated after draft drop" },
    );
    expect(patchAfterDrop.status).toBe(409);
    expect((await errorBody(patchAfterDrop)).code).toBe("DECISION_LOCKED");
  });

  it("accepts explicit CURRENT_ANALYSIS_VERSION on public POST /start and rejects older versions", async () => {
    const ctx = await makeExperimentRunHarness(makeLocalBindings);
    ctx.h.app = makeAppForRepo(
      ctx.h,
      ctx.repo,
      configStoreAccess(ctx.repo, ctx.h.bindings.kv),
      undefined,
      capturingDelivery(),
    );
    disposers.push(ctx.h.bindings.dispose);

    const fx = await experimentFixture(ctx);
    const experiment = await createExperimentDraft(ctx, fx, {
      key: "start-explicit-version",
      allocation: { control: 50, treatment: 50 },
    });

    const older = await startExperiment(ctx, fx, experiment.id, {
      analysisVersion: ANALYSIS_V1_VERSION,
      idempotency_key: "idem-v1",
    });
    expect(older.status).toBe(400);
    const olderErr = await errorBody(older);
    expect(olderErr.code).toBe("VALIDATION_ERROR");
    expect(JSON.stringify(olderErr.details)).toContain(CURRENT_ANALYSIS_VERSION);

    const current = await startExperiment(ctx, fx, experiment.id, {
      analysisVersion: CURRENT_ANALYSIS_VERSION,
      idempotency_key: "idem-v2",
    });
    expect(current.status).toBe(200);
    const started = (await current.json()) as StartResponse;
    const storedRun = await ctx.repo.experiments.getRun(
      envScope(fx.appId, fx.environmentId),
      started.run.id,
    );
    expect(storedRun?.analysisVersion).toBe(CURRENT_ANALYSIS_VERSION);
    expect(capturedRow(0).analysis_version).toBe(CURRENT_ANALYSIS_VERSION);
  });
});

async function createBinomialMetric(
  ctx: ExperimentRunHarness,
  appId: string,
  jwt: string,
  input: { key: string; eventDefinitionId: string },
) {
  const eventDefinitionId = await ensureMetricEventDefinition(
    ctx.h.bindings.d1,
    appId,
    input.eventDefinitionId,
    NOW_ISO,
  );
  const res = await request(ctx.h, "POST", `/apps/${appId}/metrics`, jwt, {
    appId,
    key: input.key,
    name: input.key,
    kind: "binomial",
    eventDefinitionId,
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { id: string };
}

function capturingDelivery(): RunSnapshotDelivery {
  return {
    apiUrl: "https://tinybird.test",
    token: "snapshot-token",
    fetch: async (input, init) => {
      captures.push({ url: input.toString(), init });
      return new Response(null, { status: 200 });
    },
  };
}

function capturedRow(index: number): RunSnapshotRow {
  return JSON.parse(String(captures[index]?.init?.body)) as RunSnapshotRow;
}
