import { AnalysisResultsEnvelopeSchema } from "@splitch/contracts";
import { describe, expect, it } from "vitest";
import { makeResultsHarness, RESULTS_PATH, resultsAuthInit } from "./results-test-harness";
import { RUN_ID, rowsByPipe } from "./results-test-support";

describe("GET experiment results activation health", () => {
  it("returns activation health without querying per-Metric pipes for a gated Run with no Metrics", async () => {
    const rows = rowsByPipe();
    const [runInput] = rows.analysis_run_inputs as Record<string, unknown>[];
    const { app, tinybird } = makeResultsHarness({
      ...rows,
      analysis_run_inputs: [
        {
          ...runInput,
          activation_metric_id: "metric_activation",
          decision_family: JSON.stringify([]),
          guardrail_decisions: JSON.stringify([]),
          metric_query_config: JSON.stringify([]),
        },
      ],
      analysis_metric_values_batch: [],
      analysis_pre_period_covariates_batch: [],
      analysis_activation_rows: [
        {
          targeting_key_hash: "control_0",
          run_id: RUN_ID,
          activation_ts: "2026-07-01T01:00:00.000Z",
          activation_ingest_ts: "2026-07-01T01:00:00.000Z",
          counterfactual: false,
          activated: true,
        },
      ],
    });

    const res = await app.request(`${RESULTS_PATH}?runId=${RUN_ID}`, resultsAuthInit("GET"));

    expect(res.status).toBe(200);
    expect(AnalysisResultsEnvelopeSchema.parse(await res.json())).toMatchObject({
      state: "ready",
      run_id: RUN_ID,
      control_variant: "control",
      stats: { health: { activation_rates: { control: 0.5, treatment: 0 } } },
    });
    expect(tinybird.calls.map((call) => call.pipeName)).toEqual([
      "analysis_run_inputs",
      "analysis_deduped_exposures",
      "analysis_activation_rows",
    ]);
  });

  it("queries per-Metric pipes when an exposure-only Run adds an exploratory Metric mid-Run", async () => {
    const rows = rowsByPipe();
    const [runInput] = rows.analysis_run_inputs as Record<string, unknown>[];
    const { app, tinybird } = makeResultsHarness({
      ...rows,
      analysis_run_inputs: [
        {
          ...runInput,
          decision_family: JSON.stringify([]),
          guardrail_decisions: JSON.stringify([]),
        },
      ],
    });

    const res = await app.request(`${RESULTS_PATH}?runId=${RUN_ID}`, resultsAuthInit("GET"));

    expect(res.status).toBe(200);
    const envelope = AnalysisResultsEnvelopeSchema.parse(await res.json());
    expect(envelope.state).toBe("ready");
    if (envelope.state !== "ready") return;
    expect(envelope.stats.arm_results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          metric_id: "conversion",
          variant: "treatment",
          exploratory: true,
          in_bh_family: false,
          decision_valid: false,
        }),
      ]),
    );
    expect(tinybird.calls.map((call) => call.pipeName)).toEqual([
      "analysis_run_inputs",
      "analysis_deduped_exposures",
      "analysis_metric_values_batch",
      "analysis_pre_period_covariates_batch",
    ]);
  });
});
