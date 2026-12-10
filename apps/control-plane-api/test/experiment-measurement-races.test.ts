import { appScope, envScope } from "@splitch/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  configStoreAccess,
  createExperimentDraft,
  type ExperimentRunHarness,
  experimentFixture,
  makeExperimentRunHarness,
  patchExperiment,
  startExperiment,
} from "../src/experiment-run-test-fixture";
import { makeAppForRepo, NOW_ISO, request } from "../src/flag-definition-test-harness";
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

describe("Run measurement race hardening", () => {
  it("refuses atomic D1 updateMetric/removeMetric on a Ratio operand locked by a running Run", async () => {
    const ctx = await makeHarness();
    const fx = await experimentFixture(ctx);
    const num = await createBinomialMetric(ctx, fx.appId, fx.jwt, "atomic-num", "atomic_num_ev");
    const den = await createBinomialMetric(ctx, fx.appId, fx.jwt, "atomic-den", "atomic_den_ev");
    const ratioRes = await request(ctx.h, "POST", `/apps/${fx.appId}/metrics`, fx.jwt, {
      appId: fx.appId,
      key: "atomic-ratio",
      name: "Atomic Ratio",
      kind: "ratio",
      numerator: { metricId: num.id },
      denominator: { metricId: den.id },
    });
    expect(ratioRes.status).toBe(200);
    const ratio = (await ratioRes.json()) as { id: string };
    const experiment = await createExperimentDraft(ctx, fx, {
      key: "atomic-ratio-lock",
      allocation: { control: 50, treatment: 50 },
      metrics: [{ metricId: ratio.id }],
    });
    expect((await startExperiment(ctx, fx, experiment.id)).status).toBe(200);

    // Simulate a TOCTOU race where updateMetric/removeMetric runs after Start committed.
    const updated = await ctx.repo.experiments.updateMetric(appScope(fx.appId), num.id, {
      name: "Raced mutation",
    });
    expect(updated).toBeNull();
    const removed = await ctx.repo.experiments.removeMetric(appScope(fx.appId), num.id);
    expect(removed).toBe(0);
    expect((await ctx.repo.experiments.getMetric(appScope(fx.appId), num.id))?.name).toBe(
      "atomic-num",
    );
  });

  it("refuses Start with stale_draft if a measurement PATCH commits before Start's D1 batch", async () => {
    const ctx = await makeHarness();
    const fx = await experimentFixture(ctx);
    const extra = await createBinomialMetric(ctx, fx.appId, fx.jwt, "late-goal", "late_goal_ev");
    const experiment = await createExperimentDraft(ctx, fx, {
      key: "start-vs-measurement-race",
      allocation: { control: 50, treatment: 50 },
    });
    const scope = envScope(fx.appId, fx.environmentId);
    const before = await ctx.repo.experiments.getExperiment(scope, experiment.id);
    expect(before).not.toBeNull();
    if (!before?.defaultVariantId) throw new Error("expected draft experiment");

    // Draft measurement PATCH lands between Start's read and Start's D1 batch.
    const patchRes = await patchExperiment(ctx, fx, experiment.id, {
      metrics: [{ metricId: fx.metricId }, { metricId: extra.id }],
    });
    expect(patchRes.status).toBe(200);

    const committed = await ctx.repo.experiments.startRun(scope, {
      experimentId: before.id,
      flagId: before.flagId,
      expectedDraft: {
        draftAllocation: before.draftAllocation,
        draftSalt: before.draftSalt,
        draftTargetingRules: before.draftTargetingRules,
        draftSegmentIds: before.draftSegmentIds,
        defaultVariantId: before.defaultVariantId,
        liveRunId: before.liveRunId,
        metrics: before.metrics,
        guardrailMetrics: before.guardrailMetrics,
        conversionWindowMs: before.conversionWindowMs,
      },
      run: {
        id: "run_stale_race",
        targetingKeyField: before.targetingKeyField,
        targetingKeyType: before.targetingKeyType,
        activationMetricId: before.activationMetricId,
        salt: "salt-race",
        allocation: JSON.stringify({ control: 50, treatment: 50 }),
        variantSet: JSON.stringify([
          { id: before.defaultVariantId, name: "control", value: false },
          { id: "var_treatment", name: "treatment", value: true },
        ]),
        targetingRules: "[]",
        confidenceLevel: before.confidenceLevel,
        horizon: "sequential",
        analysisVersion: "analysis-v2",
        plannedDurationDays: 7,
        decisionFamily: before.metrics,
        guardrailDecisions: "[]",
        metricVarianceConfig: "[]",
        configHash: "sha256:race",
        startedAt: NOW_ISO,
        createdAt: NOW_ISO,
      },
      endedAt: NOW_ISO,
      updatedAt: NOW_ISO,
    });
    expect(committed).toEqual({ ok: false, reason: "stale_draft" });
  });

  it("keeps updatedAt strictly monotonic across metadata PATCHes so snapshot_at never moves backward", async () => {
    let clock = "2026-07-02T12:00:00.000Z";
    const ctx = await makeHarness(() => clock);
    const fx = await experimentFixture(ctx);
    const experiment = await createExperimentDraft(ctx, fx, {
      key: "monotonic-metadata-patch",
      allocation: { control: 50, treatment: 50 },
      conversionWindowMs: 86_400_000,
    });
    expect((await startExperiment(ctx, fx, experiment.id)).status).toBe(200);

    clock = "2026-07-02T12:00:10.000Z";
    expect(
      (await patchExperiment(ctx, fx, experiment.id, { conversionWindowMs: 172_800_000 })).status,
    ).toBe(200);
    const firstEditRow = capturedRow(1);
    // Proves the injected test clock actually reached the API rather than a fixed NOW_ISO.
    expect(firstEditRow.snapshot_at).toBe("2026-07-02T12:00:10.000Z");

    // Delayed metadata PATCH arrives with an earlier clock reading; updatedAt must still advance.
    clock = "2026-07-02T12:00:02.000Z";
    const metaRes = await patchExperiment(ctx, fx, experiment.id, { description: "Late note" });
    expect(metaRes.status).toBe(200);
    const afterMeta = (await metaRes.json()) as { updatedAt: string };
    expect(Date.parse(afterMeta.updatedAt)).toBeGreaterThan(Date.parse(firstEditRow.snapshot_at));

    // Subsequent measurement PATCH on the same earlier clock must still outrank the first edit.
    expect(
      (await patchExperiment(ctx, fx, experiment.id, { conversionWindowMs: 259_200_000 })).status,
    ).toBe(200);
    const secondEditRow = capturedRow(2);
    expect(Date.parse(secondEditRow.snapshot_at)).toBeGreaterThan(Date.parse(afterMeta.updatedAt));
  });

  it("skips per-Experiment lookups on Metric PATCH when no Runs are running", async () => {
    const ctx = await makeExperimentRunHarness(makeLocalBindings);
    const getExperimentSpy = vi.spyOn(ctx.repo.experiments, "getExperiment");
    const listRunningRunsSpy = vi.spyOn(ctx.repo.experiments, "listRunningRuns");
    ctx.h.app = makeAppForRepo(
      ctx.h,
      ctx.repo,
      configStoreAccess(ctx.repo, ctx.h.bindings.kv),
      undefined,
      capturingDelivery(),
    );
    disposers.push(ctx.h.bindings.dispose);

    const fx = await experimentFixture(ctx);
    await createExperimentDraft(ctx, fx, {
      key: "draft-one",
      allocation: { control: 50, treatment: 50 },
    });
    await createExperimentDraft(ctx, fx, {
      key: "draft-two",
      allocation: { control: 50, treatment: 50 },
    });
    const unrelated = await createBinomialMetric(
      ctx,
      fx.appId,
      fx.jwt,
      "unrelated",
      "unrelated_ev",
    );

    getExperimentSpy.mockClear();
    listRunningRunsSpy.mockClear();

    const res = await request(ctx.h, "PATCH", `/apps/${fx.appId}/metrics/${unrelated.id}`, fx.jwt, {
      name: "Renamed unrelated",
    });
    expect(res.status).toBe(200);
    expect(listRunningRunsSpy).toHaveBeenCalled();
    expect(getExperimentSpy).not.toHaveBeenCalled();
  });
});

async function makeHarness(nowIso?: () => string): Promise<ExperimentRunHarness> {
  const ctx = await makeExperimentRunHarness(makeLocalBindings);
  if (nowIso) ctx.h.nowIso = nowIso;
  ctx.h.app = makeAppForRepo(
    ctx.h,
    ctx.repo,
    configStoreAccess(ctx.repo, ctx.h.bindings.kv),
    undefined,
    capturingDelivery(),
  );
  disposers.push(ctx.h.bindings.dispose);
  return ctx;
}

async function createBinomialMetric(
  ctx: ExperimentRunHarness,
  appId: string,
  jwt: string,
  key: string,
  eventDefinitionKey: string,
) {
  const eventDefinitionId = await ensureMetricEventDefinition(
    ctx.h.bindings.d1,
    appId,
    eventDefinitionKey,
    NOW_ISO,
  );
  const res = await request(ctx.h, "POST", `/apps/${appId}/metrics`, jwt, {
    appId,
    key,
    name: key,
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
