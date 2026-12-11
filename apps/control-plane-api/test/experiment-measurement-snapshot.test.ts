import { CURRENT_ANALYSIS_VERSION } from "@splitch/contracts";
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
import type { RunSnapshotRow } from "../src/run-snapshot";
import type { RunSnapshotDelivery } from "../src/run-snapshot-delivery";
import { ensureMetricEventDefinition } from "./metric-event-definition-fixture";
import { makePoolBindings as makeLocalBindings } from "./pool-bindings";

const captures: Array<{ url: string; init?: RequestInit }> = [];
const disposers: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  captures.length = 0;
  await Promise.all(disposers.splice(0).map((dispose) => dispose()));
});

describe("mid-Run measurement edits append recomputed Run Snapshots", () => {
  it("recomputes Conversion Window and exploratory Metrics while preserving locked commitments", async () => {
    const ctx = await harness(capturingDelivery());
    const fx = await experimentFixture(ctx);
    const secondary = await createMetric(ctx, fx.appId, fx.jwt, {
      key: "checkout-clicks",
      eventDefinitionId: "checkout_clicked",
    });
    const experiment = await createExperimentDraft(ctx, fx, {
      key: "measure-recompute",
      allocation: { control: 50, treatment: 50 },
      conversionWindowMs: 86_400_000,
    });

    const started = await startExperiment(ctx, fx, experiment.id);
    expect(started.status).toBe(200);
    const { run } = (await started.json()) as StartResponse;
    expect(captures).toHaveLength(1);
    const startRow = capturedRow(0);

    const patched = await patchExperiment(ctx, fx, experiment.id, {
      conversionWindowMs: 172_800_000,
      metrics: [{ metricId: fx.metricId }, { metricId: secondary.id }],
    });
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({
      id: experiment.id,
      liveRunId: run.id,
      conversionWindowMs: 172_800_000,
      runSnapshotShipped: true,
    });
    expect(captures).toHaveLength(2);

    const recomputedRow = capturedRow(1);
    expect(Date.parse(recomputedRow.snapshot_at)).toBeGreaterThan(Date.parse(startRow.snapshot_at));
    expect(recomputedRow).toMatchObject({
      run_id: run.id,
      started_at: startRow.started_at,
      analysis_version: CURRENT_ANALYSIS_VERSION,
      target_n: startRow.target_n,
      target_n_source: startRow.target_n_source,
      planned_duration_days: startRow.planned_duration_days,
      config_hash: startRow.config_hash,
      // Decision family stays locked to Start's goal Metric only.
      decision_family: startRow.decision_family,
    });
    expect(JSON.parse(recomputedRow.metric_query_config)).toEqual([
      expect.objectContaining({ metric_id: fx.metricId, window_duration_ms: 172_800_000 }),
      expect.objectContaining({ metric_id: secondary.id, window_duration_ms: 172_800_000 }),
    ]);
    expect(JSON.parse(recomputedRow.metric_variance_config)).toEqual([
      expect.objectContaining({ metric_id: fx.metricId }),
      expect.objectContaining({ metric_id: secondary.id }),
    ]);
  });

  it("appends exploratory Guardrails unlocked while keeping Start-time Guardrails locked", async () => {
    const ctx = await harness(capturingDelivery());
    const fx = await experimentFixture(ctx);
    const lockedGuardrail = await createMetric(ctx, fx.appId, fx.jwt, {
      key: "error-rate",
      eventDefinitionId: "error_logged",
      downsideThresholdPct: -5,
    });
    const exploratoryGuardrail = await createMetric(ctx, fx.appId, fx.jwt, {
      key: "bounce-rate",
      eventDefinitionId: "page_bounced",
      downsideThresholdPct: -10,
    });
    const experiment = await createExperimentDraft(ctx, fx, {
      key: "guardrail-recompute",
      allocation: { control: 50, treatment: 50 },
      guardrailMetrics: [{ metricId: lockedGuardrail.id }],
    });

    expect((await startExperiment(ctx, fx, experiment.id)).status).toBe(200);
    expect(captures).toHaveLength(1);

    // Even if the PATCH drops the locked guardrail from the Experiment row,
    // the live Run keeps its locked guardrail and adds the new one as exploratory.
    const patched = await patchExperiment(ctx, fx, experiment.id, {
      guardrailMetrics: [{ metricId: exploratoryGuardrail.id }],
    });
    expect(patched.status).toBe(200);
    expect(captures).toHaveLength(2);
    expect(JSON.parse(capturedRow(1).guardrail_decisions)).toEqual([
      {
        metric_id: lockedGuardrail.id,
        variant: "treatment",
        downside_threshold_pct: -5,
        guardrail_locked_at_run_start: true,
        threshold_locked_at_run_start: true,
      },
      {
        metric_id: exploratoryGuardrail.id,
        variant: "treatment",
        downside_threshold_pct: -10,
        guardrail_locked_at_run_start: false,
        threshold_locked_at_run_start: false,
      },
    ]);
  });

  it("refuses unbounded exploratory Guardrails or negative Conversion Window before writing D1", async () => {
    const ctx = await harness(capturingDelivery());
    const fx = await experimentFixture(ctx);
    const unbounded = await createMetric(ctx, fx.appId, fx.jwt, {
      key: "unbounded-guardrail",
      eventDefinitionId: "unbounded_event",
    });
    const experiment = await createExperimentDraft(ctx, fx, {
      key: "invalid-measure-edit",
      allocation: { control: 50, treatment: 50 },
      conversionWindowMs: 86_400_000,
    });
    expect((await startExperiment(ctx, fx, experiment.id)).status).toBe(200);
    expect(captures).toHaveLength(1);

    const badGuardrail = await patchExperiment(ctx, fx, experiment.id, {
      guardrailMetrics: [{ metricId: unbounded.id }],
    });
    expect(badGuardrail.status).toBe(400);
    expect((await errorBody(badGuardrail)).code).toBe("VALIDATION_ERROR");

    const badWindow = await patchExperiment(ctx, fx, experiment.id, {
      conversionWindowMs: -1,
    });
    expect(badWindow.status).toBe(400);
    expect((await errorBody(badWindow)).code).toBe("VALIDATION_ERROR");

    expect(captures).toHaveLength(1);
    const stored = await ctx.repo.experiments.getExperiment(
      envScope(fx.appId, fx.environmentId),
      experiment.id,
    );
    expect(stored?.conversionWindowMs).toBe(86_400_000);
    expect(stored?.guardrailMetrics).toBe("[]");
  });

  it("does not ship a snapshot on non-material or pure staged assignment edits", async () => {
    const ctx = await harness(capturingDelivery());
    const fx = await experimentFixture(ctx);
    const experiment = await createExperimentDraft(ctx, fx, {
      key: "non-measurement-edits",
      allocation: { control: 50, treatment: 50 },
    });
    expect((await startExperiment(ctx, fx, experiment.id)).status).toBe(200);
    expect(captures).toHaveLength(1);

    const metadata = await patchExperiment(ctx, fx, experiment.id, { description: "Updated copy" });
    expect(metadata.status).toBe(200);
    expect(await metadata.json()).not.toHaveProperty("runSnapshotShipped");

    const staged = await patchExperiment(ctx, fx, experiment.id, {
      stageForNextRun: true,
      allocation: { control: 60, treatment: 40 },
    });
    expect(staged.status).toBe(200);
    expect(await staged.json()).not.toHaveProperty("runSnapshotShipped");
    expect(captures).toHaveLength(1);
  });

  it("reports runSnapshotShipped=false loudly when Tinybird rejects the recomputed snapshot", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const ctx = await harness(failingDelivery());
    const fx = await experimentFixture(ctx);
    const experiment = await createExperimentDraft(ctx, fx, {
      key: "failed-measure-delivery",
      allocation: { control: 50, treatment: 50 },
    });
    expect((await startExperiment(ctx, fx, experiment.id)).status).toBe(200);

    const patched = await patchExperiment(ctx, fx, experiment.id, {
      conversionWindowMs: 172_800_000,
    });
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({
      conversionWindowMs: 172_800_000,
      runSnapshotShipped: false,
    });
  });
});

async function createMetric(
  ctx: ExperimentRunHarness,
  appId: string,
  jwt: string,
  input: { key: string; eventDefinitionId: string; downsideThresholdPct?: number },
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
    ...(input.downsideThresholdPct !== undefined
      ? { downsideThresholdPct: input.downsideThresholdPct }
      : {}),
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
      return Response.json({ successful_rows: 1, quarantined_rows: 0 });
    },
  };
}

function failingDelivery(): RunSnapshotDelivery {
  return {
    ...capturingDelivery(),
    fetch: async () => new Response(null, { status: 503 }),
  };
}

async function harness(runSnapshotDelivery: RunSnapshotDelivery) {
  const ctx = await makeExperimentRunHarness(makeLocalBindings);
  ctx.h.app = makeAppForRepo(
    ctx.h,
    ctx.repo,
    configStoreAccess(ctx.repo, ctx.h.bindings.kv),
    undefined,
    runSnapshotDelivery,
  );
  disposers.push(ctx.h.bindings.dispose);
  return ctx;
}

function capturedRow(index: number): RunSnapshotRow {
  return JSON.parse(String(captures[index]?.init?.body)) as RunSnapshotRow;
}
