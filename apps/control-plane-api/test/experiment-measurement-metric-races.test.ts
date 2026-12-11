import { appScope } from "@splitch/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  configStoreAccess,
  createExperimentDraft,
  type ExperimentRunHarness,
  endRun,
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

describe("Metric snapshot commit guard and conversionWindowMs validation", () => {
  it("retries measurement PATCH when an unreferenced Metric changes Event Definition before commit", async () => {
    let fx!: Awaited<ReturnType<typeof experimentFixture>>;
    let metricId = "";
    let eventB = "";
    let raced = false;
    const ctx = await makeWrappedHarness(async (c) => {
      if (raced || !metricId || !eventB) return;
      raced = true;
      const res = await request(c.h, "PATCH", `/apps/${fx.appId}/metrics/${metricId}`, fx.jwt, {
        eventDefinitionId: eventB,
      });
      expect(res.status).toBe(200);
    });

    fx = await experimentFixture(ctx);
    const eventA = await ensureMetricEventDefinition(ctx.h.bindings.d1, fx.appId, "ev_a", NOW_ISO);
    eventB = await ensureMetricEventDefinition(ctx.h.bindings.d1, fx.appId, "ev_b", NOW_ISO);
    const secondary = await createBinomialMetricWithEvent(ctx, fx.appId, fx.jwt, "raced", eventA);
    const experiment = await createExperimentDraft(ctx, fx, {
      key: "metric-binding-race",
      allocation: { control: 50, treatment: 50 },
    });
    expect((await startExperiment(ctx, fx, experiment.id)).status).toBe(200);

    metricId = secondary.id;
    const patched = await patchExperiment(ctx, fx, experiment.id, {
      metrics: [{ metricId: fx.metricId }, { metricId: secondary.id }],
    });
    expect(patched.status).toBe(200);
    expect(raced).toBe(true);
    expect(captures).toHaveLength(2);
    expect(JSON.parse(capturedRow(1).metric_query_config)).toContainEqual(
      expect.objectContaining({ metric_id: secondary.id, event_definition_id: eventB }),
    );
  });

  it("retries measurement PATCH when a Ratio operand mutates before commit", async () => {
    let fx!: Awaited<ReturnType<typeof experimentFixture>>;
    let numeratorId = "";
    let eventB = "";
    let raced = false;
    const ctx = await makeWrappedHarness(async (c) => {
      if (raced || !numeratorId || !eventB) return;
      raced = true;
      const res = await request(c.h, "PATCH", `/apps/${fx.appId}/metrics/${numeratorId}`, fx.jwt, {
        eventDefinitionId: eventB,
      });
      expect(res.status).toBe(200);
    });

    fx = await experimentFixture(ctx);
    const eventA = await ensureMetricEventDefinition(ctx.h.bindings.d1, fx.appId, "r_a", NOW_ISO);
    eventB = await ensureMetricEventDefinition(ctx.h.bindings.d1, fx.appId, "r_b", NOW_ISO);
    const eventDen = await ensureMetricEventDefinition(
      ctx.h.bindings.d1,
      fx.appId,
      "r_den",
      NOW_ISO,
    );
    const num = await createBinomialMetricWithEvent(ctx, fx.appId, fx.jwt, "r-num", eventA);
    const den = await createBinomialMetricWithEvent(ctx, fx.appId, fx.jwt, "r-den", eventDen);
    const ratioRes = await request(ctx.h, "POST", `/apps/${fx.appId}/metrics`, fx.jwt, {
      appId: fx.appId,
      key: "r-ratio",
      name: "Raced Ratio",
      kind: "ratio",
      numerator: { metricId: num.id },
      denominator: { metricId: den.id },
    });
    expect(ratioRes.status).toBe(200);
    const ratio = (await ratioRes.json()) as { id: string };
    const experiment = await createExperimentDraft(ctx, fx, {
      key: "ratio-operand-race",
      allocation: { control: 50, treatment: 50 },
    });
    expect((await startExperiment(ctx, fx, experiment.id)).status).toBe(200);

    numeratorId = num.id;
    const patched = await patchExperiment(ctx, fx, experiment.id, {
      metrics: [{ metricId: fx.metricId }, { metricId: ratio.id }],
    });
    expect(patched.status).toBe(200);
    expect(raced).toBe(true);
    expect(JSON.parse(capturedRow(1).metric_query_config)).toContainEqual(
      expect.objectContaining({
        metric_id: ratio.id,
        numerator: expect.objectContaining({ event_definition_id: eventB }),
      }),
    );
  });

  it("rejects unsafe integer conversionWindowMs before persisting or shipping a Run Snapshot", async () => {
    const ctx = await makeWrappedHarness();
    const fx = await experimentFixture(ctx);
    const experiment = await createExperimentDraft(ctx, fx, {
      key: "unsafe-window",
      allocation: { control: 50, treatment: 50 },
      conversionWindowMs: 86_400_000,
    });
    expect((await startExperiment(ctx, fx, experiment.id)).status).toBe(200);

    const bad = await patchExperiment(ctx, fx, experiment.id, { conversionWindowMs: 2 ** 53 });
    expect(bad.status).toBe(400);
    expect((await errorBody(bad)).code).toBe("VALIDATION_ERROR");
    expect(captures).toHaveLength(1);
  });
});

describe("Metric PATCH and DELETE retry across Start/End races", () => {
  it("retries PATCH /metrics instead of returning 404 when Start blocks and End clears before recheck", async () => {
    let fx!: Awaited<ReturnType<typeof experimentFixture>>;
    let experimentId = "";
    let injected = false;
    const ctx = await makeStartEndRaceHarness("updateMetric", async (c, runBase) => {
      if (injected || !experimentId) return false;
      injected = true;
      const started = await startExperiment(c, fx, experimentId);
      expect(started.status).toBe(200);
      const { run } = (await started.json()) as StartResponse;
      expect(await runBase()).toBeNull();
      expect((await endRun(c, fx, run.id)).status).toBe(200);
      return true;
    });

    fx = await experimentFixture(ctx);
    const ev = await ensureMetricEventDefinition(ctx.h.bindings.d1, fx.appId, "p_race", NOW_ISO);
    const metric = await createBinomialMetricWithEvent(ctx, fx.appId, fx.jwt, "p-race", ev);
    const experiment = await createExperimentDraft(ctx, fx, {
      key: "metric-patch-start-end-race",
      allocation: { control: 50, treatment: 50 },
      metrics: [{ metricId: metric.id }],
    });
    experimentId = experiment.id;

    const res = await request(ctx.h, "PATCH", `/apps/${fx.appId}/metrics/${metric.id}`, fx.jwt, {
      name: "Updated after Start/End race",
    });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toMatchObject({ name: "Updated after Start/End race" });
    expect(injected).toBe(true);
    expect((await ctx.repo.experiments.getMetric(appScope(fx.appId), metric.id))?.name).toBe(
      "Updated after Start/End race",
    );
  });

  it("retries DELETE /metrics and actually deletes when Start blocks and End clears before recheck", async () => {
    let fx!: Awaited<ReturnType<typeof experimentFixture>>;
    let experimentId = "";
    let injected = false;
    const ctx = await makeStartEndRaceHarness("removeMetric", async (c, runBase) => {
      if (injected || !experimentId) return false;
      injected = true;
      const started = await startExperiment(c, fx, experimentId);
      expect(started.status).toBe(200);
      const { run } = (await started.json()) as StartResponse;
      expect(await runBase()).toBe(0);
      expect((await endRun(c, fx, run.id)).status).toBe(200);
      return true;
    });

    fx = await experimentFixture(ctx);
    const experiment = await createExperimentDraft(ctx, fx, {
      key: "metric-delete-start-end-race",
      allocation: { control: 50, treatment: 50 },
    });
    experimentId = experiment.id;

    const res = await request(ctx.h, "DELETE", `/apps/${fx.appId}/metrics/${fx.metricId}`, fx.jwt);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true });
    expect(injected).toBe(true);
    expect(await ctx.repo.experiments.getMetric(appScope(fx.appId), fx.metricId)).toBeNull();
  });
});

async function makeWrappedHarness(
  beforeExperimentUpdate?: (ctx: ExperimentRunHarness) => Promise<void>,
): Promise<ExperimentRunHarness> {
  const ctx = await makeExperimentRunHarness(makeLocalBindings);
  const repo = beforeExperimentUpdate
    ? {
        ...ctx.repo,
        experiments: {
          ...ctx.repo.experiments,
          async updateExperiment(
            ...args: Parameters<typeof ctx.repo.experiments.updateExperiment>
          ) {
            await beforeExperimentUpdate(ctx);
            return ctx.repo.experiments.updateExperiment(...args);
          },
        },
      }
    : ctx.repo;
  ctx.h.app = makeAppForRepo(
    ctx.h,
    repo,
    configStoreAccess(ctx.repo, ctx.h.bindings.kv),
    undefined,
    capturingDelivery(),
  );
  disposers.push(ctx.h.bindings.dispose);
  return ctx;
}

async function makeStartEndRaceHarness(
  method: "updateMetric" | "removeMetric",
  onCall: (ctx: ExperimentRunHarness, runBase: () => Promise<unknown>) => Promise<boolean>,
): Promise<ExperimentRunHarness> {
  const ctx = await makeExperimentRunHarness(makeLocalBindings);
  const experiments = {
    ...ctx.repo.experiments,
    ...(method === "updateMetric"
      ? {
          async updateMetric(...args: Parameters<typeof ctx.repo.experiments.updateMetric>) {
            const ran = await onCall(ctx, () => ctx.repo.experiments.updateMetric(...args));
            return ran ? null : ctx.repo.experiments.updateMetric(...args);
          },
        }
      : {
          async removeMetric(...args: Parameters<typeof ctx.repo.experiments.removeMetric>) {
            const ran = await onCall(ctx, () => ctx.repo.experiments.removeMetric(...args));
            return ran ? 0 : ctx.repo.experiments.removeMetric(...args);
          },
        }),
  };
  ctx.h.app = makeAppForRepo(
    ctx.h,
    { ...ctx.repo, experiments },
    configStoreAccess(ctx.repo, ctx.h.bindings.kv),
    undefined,
    capturingDelivery(),
  );
  disposers.push(ctx.h.bindings.dispose);
  return ctx;
}

async function createBinomialMetricWithEvent(
  ctx: ExperimentRunHarness,
  appId: string,
  jwt: string,
  key: string,
  eventDefinitionId: string,
) {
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
      return Response.json({ successful_rows: 1, quarantined_rows: 0 });
    },
  };
}

function capturedRow(index: number): RunSnapshotRow {
  return JSON.parse(String(captures[index]?.init?.body)) as RunSnapshotRow;
}
