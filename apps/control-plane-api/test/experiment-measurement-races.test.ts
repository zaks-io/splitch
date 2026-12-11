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
    const commit = ctx.repo.experiments.startRun;
    const attempt = vi
      .spyOn(ctx.repo.experiments, "startRun")
      .mockImplementationOnce(async (...args) => {
        // Land the PATCH after the handler prepared the real Run and its delivery payload.
        const patch = await patchExperiment(ctx, fx, experiment.id, {
          metrics: [{ metricId: fx.metricId }, { metricId: extra.id }],
        });
        expect(patch.status).toBe(200);
        return commit(...args);
      });
    const response = await startExperiment(ctx, fx, experiment.id);
    expect(response.status).toBe(503);
    await expect(attempt.mock.results[0]?.value).resolves.toEqual({
      ok: false,
      reason: "stale_draft",
    });
    expect(captures).toHaveLength(0);
  });
});

describe("Experiment and Metric updates", () => {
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

it.each(["edit Metric source", "delete Metric", "edit confidence"] as const)(
  "keeps the draft and skips the snapshot if a concurrent %s wins before Start commits",
  async (change) => {
    const ctx = await makeHarness();
    const fx = await experimentFixture(ctx);
    const experiment = await createExperimentDraft(ctx, fx, {
      key: "start-commit-race",
      allocation: { control: 50, treatment: 50 },
    });
    const eventId = await ensureMetricEventDefinition(
      ctx.h.bindings.d1,
      fx.appId,
      "alternate",
      NOW_ISO,
    );
    const commit = ctx.repo.experiments.startRun;
    vi.spyOn(ctx.repo.experiments, "startRun").mockImplementationOnce(async (...args) => {
      const path = `/apps/${fx.appId}/metrics/${fx.metricId}`;
      let response: Response;
      if (change === "edit confidence") {
        response = await patchExperiment(ctx, fx, experiment.id, { confidenceLevel: 0.99 });
      } else if (change === "delete Metric") {
        response = await request(ctx.h, "DELETE", path, fx.jwt);
      } else {
        response = await request(ctx.h, "PATCH", path, fx.jwt, { eventDefinitionId: eventId });
      }
      expect(response.status).toBe(200);
      return commit(...args);
    });
    const start = await startExperiment(ctx, fx, experiment.id);
    expect(start.status).toBe(503);
    expect(await start.json()).toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    const scope = envScope(fx.appId, fx.environmentId);
    expect(await ctx.repo.experiments.getExperiment(scope, experiment.id)).toMatchObject({
      liveRunId: null,
      status: "draft",
    });
    expect(await ctx.repo.experiments.listRunningRuns(scope)).toHaveLength(0);
    expect(captures).toHaveLength(0);
    if (change === "edit Metric source") {
      expect((await startExperiment(ctx, fx, experiment.id)).status).toBe(200);
      expect(JSON.parse(capturedRow(0).metric_query_config)).toContainEqual(
        expect.objectContaining({ metric_id: fx.metricId, event_definition_id: eventId }),
      );
    }
  },
);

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
      return Response.json({ successful_rows: 1, quarantined_rows: 0 });
    },
  };
}

function capturedRow(index: number): RunSnapshotRow {
  return JSON.parse(String(captures[index]?.init?.body)) as RunSnapshotRow;
}
