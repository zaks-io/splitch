import { appScope, envScope, type Repository } from "@splitch/db";
import { flagRow } from "@splitch/db/testing";
import { describe, expect, it, vi } from "vitest";
import { createRunAttentionReader, type RunAttentionReader } from "./attention-analysis-reader";
import { ATTENTION_TEST_TIMEOUT, repository } from "./attention-rollup-fixture";
import { ids, NOW } from "./config-store-fixture-data";
import { setupOverviewFixture } from "./overview-flag-change-test-fixture";
import { OVERVIEW_ANALYSIS_READ_LIMIT } from "./overview-thresholds";
import { CALM, overview } from "./panel-overview-fixture";

/**
 * The Overview's Analysis read budget is enforced by a BOUNDED read, not by
 * counting rows an unbounded read has already paid for.
 */
setupOverviewFixture();

/** The seeded graph already carries one running Experiment in this Environment. */
const SEEDED_RUNNING = 1;

/** Brings this Environment's running-Experiment count to exactly `total`. */
async function seedRunningTo(total: number): Promise<void> {
  const repo = repository();
  const scope = envScope(ids.appId, ids.environmentId);
  const template = await repo.experiments.getRun(scope, ids.liveRunId);
  if (!template) throw new Error("Missing seeded Run");
  const flagScope = appScope(ids.appId);
  for (let index = 0; index < total - SEEDED_RUNNING; index += 1) {
    const experimentId = `exp_bound_${String(index).padStart(3, "0")}`;
    const runId = `run_bound_${index}`;
    const flagId = `flag_bound_${String(index).padStart(3, "0")}`;
    await repo.flags.flags.insert(
      flagScope,
      flagRow({
        lifecycleClass: "ops",
        id: flagId,
        appId: ids.appId,
        key: `bound-flag-${index}`,
        name: `Bound Flag ${index}`,
        createdAt: NOW,
        updatedAt: NOW,
      }),
    );
    await repo.experiments.experiments.insert(scope, {
      id: experimentId,
      appId: ids.appId,
      environmentId: ids.environmentId,
      key: `bound-${index}`,
      flagId,
      name: `Bound ${index}`,
      status: "running",
      targetingKeyField: "userId",
      targetingKeyType: "user",
      metrics: "[]",
      guardrailMetrics: "[]",
      dimensions: "[]",
      liveRunId: runId,
      createdAt: NOW,
      updatedAt: NOW,
    });
    await repo.experiments.runs.insert(scope, { ...template, id: runId, experimentId });
  }
}

/** Watches the one read the budget governs, so the LIMIT it carries is visible. */
function spyOnRunningExperiments(repo: Repository) {
  const listRunningExperiments = vi.fn(
    repo.experiments.listRunningExperiments.bind(repo.experiments),
  );
  const spied: Repository = {
    ...repo,
    experiments: { ...repo.experiments, listRunningExperiments },
  };
  return { spied, listRunningExperiments };
}

/** Counts summaries requested from Analysis. */
function countingReader(): { reader: RunAttentionReader; reads: () => number } {
  let reads = 0;
  return {
    reader: {
      async read(_appId, runs) {
        reads += runs.length;
        return runs.map(() => CALM);
      },
    },
    reads: () => reads,
  };
}

describe("panelOverviewRead running-Experiment read bound", () => {
  it(
    "never materializes more running Experiments than the budget allows",
    async () => {
      // Well past the budget, so an unbounded read returns a visibly larger page.
      await seedRunningTo(OVERVIEW_ANALYSIS_READ_LIMIT + 10);
      const { spied, listRunningExperiments } = spyOnRunningExperiments(repository());

      const response = await overview(countingReader().reader, { repo: spied });

      expect(response.status).toBe(200);
      // THE assertion of this file. The refusal alone cannot tell a bounded read
      // apart from an unbounded one refused after the fact; only the size of the
      // page the repository returned can. Exactly `+ 1`: the extra row is what
      // makes truncation OBSERVED rather than inferred.
      const rows = await listRunningExperiments.mock.results[0]?.value;
      expect(rows).toHaveLength(OVERVIEW_ANALYSIS_READ_LIMIT + 1);
    },
    ATTENTION_TEST_TIMEOUT,
  );

  it(
    "refuses the budget-blown Environment instead of classifying the page it read",
    async () => {
      await seedRunningTo(OVERVIEW_ANALYSIS_READ_LIMIT + 1);
      const counting = countingReader();

      const response = await overview(counting.reader);
      const overviewBody = (await response.json()) as { experiments: unknown };

      expect(overviewBody.experiments).toEqual({
        status: "unavailable",
        reason: "read_budget_exceeded",
        retryable: false,
      });
      // A truncated attention list renders as "nothing needs you", so the bounded
      // page is thrown away rather than classified.
      expect(counting.reads()).toBe(0);
    },
    ATTENTION_TEST_TIMEOUT,
  );

  it(
    "keeps measured decisions and failures visible alongside a permanent refusal in a 200-Run batch",
    async () => {
      await seedRunningTo(200);
      const reader = createRunAttentionReader({
        async fetch(request) {
          const { runs } = (await request.json()) as { runs: Array<{ experimentId: string }> };
          expect(runs).toHaveLength(200);
          return Response.json({
            appId: ids.appId,
            items: runs.map((run, index) => ({
              run,
              reading:
                index === 0
                  ? { state: "unavailable", reason: "invalid_analysis_inputs", retryable: false }
                  : { ...CALM, srm: index === 1, significanceReached: index === 2 },
            })),
          });
        },
      });
      const response = await overview(reader);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        experiments: {
          status: "ok",
          needingDecision: [{ reasons: ["significance_reached"] }],
          failing: [{ reasons: ["srm_firing"] }],
          noData: [],
          unavailableRuns: [{ reason: "invalid_analysis_inputs", retryable: false }],
        },
      });
    },
    ATTENTION_TEST_TIMEOUT,
  );

  it(
    "classifies a full budget of running Experiments without refusing it",
    async () => {
      // Exactly on the ceiling. `>` and `>=` disagree only here, so a case seeded
      // anywhere else passes for either predicate.
      await seedRunningTo(OVERVIEW_ANALYSIS_READ_LIMIT);
      const counting = countingReader();

      const response = await overview(counting.reader);
      const overviewBody = (await response.json()) as { experiments: { status: string } };

      expect(overviewBody.experiments.status).toBe("ok");
      // Every admitted Experiment was actually read, so the budget admitted the
      // whole page rather than a silently shortened one.
      expect(counting.reads()).toBe(OVERVIEW_ANALYSIS_READ_LIMIT);
    },
    ATTENTION_TEST_TIMEOUT,
  );
});
