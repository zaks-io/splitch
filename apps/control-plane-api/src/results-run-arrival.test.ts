import { describe, expect, it, vi } from "vitest";
import { binding, deps, RESULTS_PATH, stubRun } from "./delegated-routes-test-fixtures";
import { panelAnalysisFailureResponse } from "./panel-analysis-failure";
import { LATEST_RUN_ID, repository, results } from "./panel-experiment-results-test-harness";
import { RUN_ARRIVAL_WINDOW_MS } from "./results-run-arrival";
import { makeTestApp as createApp } from "./test-app-fixture";

const startedAgo = (ms: number) => new Date(Date.now() - ms).toISOString();
/** Named unlike every default, so a hardcoded Control name cannot pass. */
const variantSet = JSON.stringify([
  { id: "variant_control", name: "checkout-v1", value: false },
  { id: "variant_treatment", name: "checkout-v2", value: true },
]);
const refusal = (code: string, status = 404) =>
  Response.json({ code, message: "refused", details: {} }, { status });

async function panelResults(startedAt: string, response: Response) {
  const repo = repository();
  const latest = await repo.experiments.getRun({} as never, LATEST_RUN_ID);
  if (!latest) throw new Error("fixture lost its latest Run");
  return results(
    vi.fn(async () => response),
    {},
    repository({ runs: [{ ...latest, startedAt, variantSet }] }),
  ).catch(panelAnalysisFailureResponse);
}

function publicResults(startedAt: string, response: Response) {
  return createApp(
    deps({
      bindings: { "analysis-api": binding([], response) },
      experiments: {
        getExperiment: vi.fn(async () => ({ id: "exp_1", status: "running" })),
        listRunsForExperiment: vi.fn(async () => [{ id: "run_1", runNumber: 1 }]),
        getRun: vi.fn(async () => ({ ...stubRun("run_1", 1), startedAt, variantSet })),
      },
    }),
  ).request(RESULTS_PATH, { headers: { authorization: "Bearer stub" } });
}

describe.each([
  ["Panel", panelResults],
  ["public", publicResults],
])("%s Results for a Run Analysis cannot read yet", (_door, read) => {
  it("is waiting for Exposures just after Start", async () => {
    const response = await read(startedAgo(5_000), refusal("RUN_NOT_FOUND"));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      state: "no_data",
      missing: "exposures",
      control: { state: "frozen", variant: "checkout-v1" },
    });
  });

  it("is still refused once the Run should have arrived", async () => {
    const response = await read(startedAgo(RUN_ARRIVAL_WINDOW_MS), refusal("RUN_NOT_FOUND"));
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: "RUN_NOT_FOUND" });
  });

  it.each([
    ["EXPERIMENT_NOT_FOUND", 404],
    ["SERVICE_UNAVAILABLE", 503],
  ])("does not hide %s", async (code, status) => {
    const response = await read(startedAgo(5_000), refusal(code, status));
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ code });
  });
});
