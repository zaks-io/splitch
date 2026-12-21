import { describe, expect, it } from "vitest";
import type { RunAttentionReader } from "./attention-analysis-reader";
import {
  ATTENTION_TEST_TIMEOUT,
  authFor,
  DEV_EXPERIMENT_ID,
  type EnvironmentAttentionItem,
  harness,
  itemFor,
  QA_ENVIRONMENT_ID,
  readySummary,
  setupAttentionRollupFixture,
  USER_ID,
} from "./attention-rollup-fixture";
import { ids } from "./config-store-fixture-data";

setupAttentionRollupFixture();

describe("GET /apps/:appId/attention-rollup", { timeout: ATTENTION_TEST_TIMEOUT }, () => {
  it("marks only the Environment whose current results carry SRM/Guardrail attention", async () => {
    const calls: Array<{ appId: string; environmentId: string; experimentId: string }> = [];
    const runAttention: RunAttentionReader = {
      async read(appId, runs, actorId) {
        expect(actorId).toBe(USER_ID);
        calls.push(...runs.map((run) => ({ appId, ...run })));
        return runs.map((run) =>
          run.environmentId === ids.environmentId
            ? readySummary({ srm: true, guardrail: true })
            : readySummary(),
        );
      },
    };
    const app = harness(runAttention, authFor(ids.appId, USER_ID));

    const response = await app.request(`/apps/${ids.appId}/attention-rollup`, {
      headers: { authorization: "Bearer valid" },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      appId: ids.appId,
      items: [
        {
          environmentId: ids.devEnvironmentId,
          state: "clear",
          srm: false,
          guardrail: false,
        },
        {
          environmentId: ids.environmentId,
          state: "attention",
          srm: true,
          guardrail: true,
        },
        {
          environmentId: QA_ENVIRONMENT_ID,
          state: "no_data",
          srm: false,
          guardrail: false,
        },
      ],
    });
    expect(calls).toEqual([
      {
        appId: ids.appId,
        environmentId: ids.devEnvironmentId,
        experimentId: DEV_EXPERIMENT_ID,
        runId: "run_attention_dev",
      },
      {
        appId: ids.appId,
        environmentId: ids.environmentId,
        experimentId: ids.experimentId,
        runId: ids.liveRunId,
      },
    ]);
  });

  it("keeps srm and guardrail attention distinct per Environment", async () => {
    // Seeded so that swapping the two booleans, or collapsing either into the
    // other, changes this expectation: dev carries SRM only, prod Guardrail only.
    const runAttention: RunAttentionReader = {
      async read(_appId, runs) {
        return runs.map((run) =>
          run.environmentId === ids.devEnvironmentId
            ? readySummary({ srm: true })
            : readySummary({ guardrail: true }),
        );
      },
    };
    const app = harness(runAttention, authFor(ids.appId, USER_ID));

    const response = await app.request(`/apps/${ids.appId}/attention-rollup`, {
      headers: { authorization: "Bearer valid" },
    });
    const body = (await response.json()) as { items: EnvironmentAttentionItem[] };

    expect(response.status).toBe(200);
    expect(itemFor(body.items, ids.devEnvironmentId)).toEqual({
      environmentId: ids.devEnvironmentId,
      state: "attention",
      srm: true,
      guardrail: false,
    });
    expect(itemFor(body.items, ids.environmentId)).toEqual({
      environmentId: ids.environmentId,
      state: "attention",
      srm: false,
      guardrail: true,
    });
  });

  it("makes an Environment with only collecting Runs explicitly no_data", async () => {
    const app = harness(
      {
        async read(_appId, runs) {
          return runs.map(() => ({ state: "no_data" as const }));
        },
      },
      authFor(ids.appId, USER_ID),
    );

    const response = await app.request(`/apps/${ids.appId}/attention-rollup`, {
      headers: { authorization: "Bearer valid" },
    });
    const body = (await response.json()) as { items: Array<Record<string, unknown>> };

    expect(response.status).toBe(200);
    expect(body.items).toEqual(
      expect.arrayContaining([
        {
          environmentId: ids.environmentId,
          state: "no_data",
          srm: false,
          guardrail: false,
        },
      ]),
    );
  });
});
