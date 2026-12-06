import { describe, expect, it, vi } from "vitest";
import { createRunAttentionReader, type RunAttentionReader } from "./attention-analysis-reader";
import { ANALYSIS_READ_LIMIT, ENVIRONMENT_FANOUT_LIMIT } from "./attention-rollup";
import {
  ATTENTION_TEST_TIMEOUT,
  authFor,
  harness,
  QA_ENVIRONMENT_ID,
  readySummary,
  repository,
  setupAttentionRollupFixture,
  spyOnPlanningReads,
  USER_ID,
} from "./attention-rollup-fixture";
import {
  seedEnvironments,
  seedRunningExperiments,
  seedRunningExperimentWithoutRun,
} from "./attention-rollup-seeds";
import { ids } from "./config-store-fixture-data";

setupAttentionRollupFixture();

describe("attention rollup Analysis fan-out bounds", { timeout: ATTENTION_TEST_TIMEOUT }, () => {
  // Both budgets are pinned to literals here, not derived from the imported
  // constants: setup and expectation computed from the same constant move
  // together, so raising production to 201 would leave the pair green.
  it("pins both fan-out budgets to their documented values", () => {
    expect(ANALYSIS_READ_LIMIT).toBe(200);
    expect(ENVIRONMENT_FANOUT_LIMIT).toBe(200);
  });

  it("refuses the 201st Analysis read instead of truncating", async () => {
    const repo = repository();
    await seedRunningExperiments(repo, QA_ENVIRONMENT_ID, 199);
    const read = vi.fn<RunAttentionReader["read"]>();
    const app = harness({ read }, authFor(ids.appId, USER_ID));

    const response = await app.request(`/apps/${ids.appId}/attention-rollup`, {
      headers: { authorization: "Bearer valid" },
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      code: "ATTENTION_FANOUT_LIMIT_EXCEEDED",
      details: {
        appId: ids.appId,
        limit: 200,
        runningExperiments: 201,
        recommendedAction: "READ_PER_ENVIRONMENT",
      },
    });
    expect(read).not.toHaveBeenCalled();
  });

  // The materializing per-Environment read is itself bounded (to
  // `ANALYSIS_READ_LIMIT + 1` rows), so once an Environment holds more running
  // Experiments than that bound, `reads.length` for that Environment is a
  // floor, not a total. The reported `runningExperiments` must still be the
  // true count: 210 seeded in QA plus the 2 the fixture seeds elsewhere, not
  // 201 (the bounded read's own cap) plus 2.
  it("reports the true running-Experiment count, never the bounded read's page size", async () => {
    const repo = repository();
    await seedRunningExperiments(repo, QA_ENVIRONMENT_ID, 210);
    const read = vi.fn<RunAttentionReader["read"]>();
    const app = harness({ read }, authFor(ids.appId, USER_ID));

    const response = await app.request(`/apps/${ids.appId}/attention-rollup`, {
      headers: { authorization: "Bearer valid" },
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      code: "ATTENTION_FANOUT_LIMIT_EXCEEDED",
      details: {
        appId: ids.appId,
        limit: 200,
        runningExperiments: 212,
        recommendedAction: "READ_PER_ENVIRONMENT",
      },
    });
    expect(read).not.toHaveBeenCalled();
  });

  // The bound exists so an Environment with more running Experiments than any
  // read bound can still be DETECTED as truncated rather than materializing
  // every row and reporting whatever that happens to total (see
  // attention-rollup-plan-guard.test.ts for the completeness check this feeds).
  // Spying on the real, unmocked read proves the bound is actually applied, not
  // merely documented: without `{ limit: ANALYSIS_READ_LIMIT + 1 }` this read
  // would return all 212 rows, not 201.
  it("bounds the per-Environment materializing read to ANALYSIS_READ_LIMIT + 1 rows", async () => {
    const repo = repository();
    await seedRunningExperiments(repo, QA_ENVIRONMENT_ID, 210);
    const read = vi.fn<RunAttentionReader["read"]>();
    const { spied, listRunningExperiments } = spyOnPlanningReads(repo);
    const app = harness({ read }, authFor(ids.appId, USER_ID), spied);

    const response = await app.request(`/apps/${ids.appId}/attention-rollup`, {
      headers: { authorization: "Bearer valid" },
    });

    expect(response.status).toBe(409);
    // One call per Environment (dev, prod, qa); find QA's by its scope rather
    // than assuming call order, since `mapWithConcurrency` does not guarantee it.
    const qaCallIndex = listRunningExperiments.mock.calls.findIndex(
      ([scope]) => scope.environmentId === QA_ENVIRONMENT_ID,
    );
    const rows = await listRunningExperiments.mock.results[qaCallIndex]?.value;
    expect(rows).toHaveLength(ANALYSIS_READ_LIMIT + 1);
  });

  it("refuses before planning when the Environment count alone is over budget", async () => {
    const repo = repository();
    // 200 bulk Environments on top of the three the fixture seeds: 203 > 200.
    await seedEnvironments(repo, 200);
    const read = vi.fn<RunAttentionReader["read"]>();
    const { spied, listRunningExperiments, listPermanentEnvironments } = spyOnPlanningReads(repo);
    const app = harness({ read }, authFor(ids.appId, USER_ID), spied);

    const response = await app.request(`/apps/${ids.appId}/attention-rollup`, {
      headers: { authorization: "Bearer valid" },
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      code: "ATTENTION_FANOUT_LIMIT_EXCEEDED",
      details: {
        appId: ids.appId,
        limit: 200,
        // The true count, from the COUNT probe. A bounded read alone can only
        // see 201, and reporting that in an error explaining the refusal would
        // be a fabricated number.
        environments: 203,
        // Planning never ran, so there is no honest running-Experiment count.
        runningExperiments: null,
        recommendedAction: "READ_PER_ENVIRONMENT",
      },
    });
    expect(read).not.toHaveBeenCalled();
    // The read that enforces the budget must itself be bounded: one row past the
    // budget decides it, and materializing all 203 is the work being refused.
    const rows = await listPermanentEnvironments.mock.results[0]?.value;
    expect(rows).toHaveLength(201);
    // The point of this budget is that it fires BEFORE the per-Environment D1
    // fan-out it exists to prevent; observing Analysis reads alone cannot tell
    // the difference between refusing early and refusing after 203 D1 reads.
    expect(listRunningExperiments).not.toHaveBeenCalled();
  });

  // A `running` Experiment with no liveRunId is a corrupt row of ours. Rendering
  // it as a retryable SERVICE_UNAVAILABLE would tell a polling agent to wait out
  // a fault that waiting never repairs.
  it("refuses a running Experiment with no live Run as a non-retryable fault", async () => {
    const repo = repository();
    const experimentId = await seedRunningExperimentWithoutRun(repo, QA_ENVIRONMENT_ID);
    const read = vi
      .fn<RunAttentionReader["read"]>()
      .mockImplementation(async (_appId, runs) => runs.map(() => readySummary()));
    const app = harness({ read }, authFor(ids.appId, USER_ID));

    const response = await app.request(`/apps/${ids.appId}/attention-rollup`, {
      headers: { authorization: "Bearer valid" },
    });
    const body = (await response.json()) as { code: string; message: string; details: unknown };

    expect(response.status).toBe(500);
    expect(body.code).toBe("INTERNAL_SERVER_ERROR");
    expect(body.message).toContain(experimentId);
    expect(body.details).not.toHaveProperty("retryAfterMs");
    expect(response.headers.get("retry-after")).toBeNull();
  });
});

// Exercised at the exact boundary. `> LIMIT` and `>= LIMIT` disagree only on
// the limit itself, so testing 202-vs-refused would pass for either.
it(
  "reads 200 running Experiments in one batch",
  async () => {
    const repo = repository();
    // Two running Experiments already exist (dev + prod), so seed 198.
    await seedRunningExperiments(repo, QA_ENVIRONMENT_ID, 198);
    let incompleteEnvironment: string | undefined;
    const fetch = vi.fn(async (request: Request) => {
      expect(new URL(request.url).pathname).toBe(`/internal/apps/${ids.appId}/run-attention`);
      const { runs } = (await request.json()) as { runs: Array<{ environmentId: string }> };
      expect(runs).toHaveLength(200);
      const unavailableIndex = runs.findIndex((run) => run.environmentId === incompleteEnvironment);
      return Response.json({
        appId: ids.appId,
        items: runs.map((run, index) => ({
          run,
          reading:
            index === unavailableIndex
              ? { state: "unavailable", reason: "analysis_provenance", retryable: false }
              : readySummary({
                  srm:
                    index === 1 ||
                    (incompleteEnvironment === QA_ENVIRONMENT_ID && index === unavailableIndex + 1),
                }),
        })),
      });
    });
    const app = harness(createRunAttentionReader({ fetch }), authFor(ids.appId, USER_ID));
    const poll = () =>
      app.request(`/apps/${ids.appId}/attention-rollup`, {
        headers: { authorization: "Bearer valid" },
      });

    const first = await poll();
    const second = await poll();
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(await second.json()).toEqual(await first.json());
    expect(fetch).toHaveBeenCalledTimes(2);
    incompleteEnvironment = ids.devEnvironmentId;
    const incomplete = await poll();
    expect(incomplete.status).toBe(200);
    await expect(incomplete.json()).resolves.toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({ state: "attention", srm: true }),
        expect.objectContaining({
          state: "unavailable",
          unavailableRuns: [
            expect.objectContaining({ reason: "analysis_provenance", retryable: false }),
          ],
        }),
      ]),
    });
    incompleteEnvironment = QA_ENVIRONMENT_ID;
    const mixed = await poll();
    expect(mixed.status).toBe(200);
    await expect(mixed.json()).resolves.toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({
          environmentId: QA_ENVIRONMENT_ID,
          state: "attention",
          srm: true,
          unavailableRuns: [expect.objectContaining({ reason: "analysis_provenance" })],
        }),
      ]),
    });
  },
  ATTENTION_TEST_TIMEOUT,
);
