import { AnalysisResultsEnvelopeSchema } from "@splitch/contracts";
import { describe, expect, it } from "vitest";
import { makeResultsHarness, RESULTS_PATH, resultsAuthInit } from "./results-test-harness";
import {
  APP_ID,
  ENVIRONMENT_ID,
  type RowsByPipe,
  RUN_ID,
  rowsByPipe,
} from "./results-test-support";

describe("Experiment Results cohort_effect zero-variance regression", () => {
  it("returns HTTP 200 with zero_variance buckets instead of failing Results", async () => {
    const fixture = zeroVarianceRowsByPipe();
    const { app } = makeResultsHarness(fixture);
    const response = await app.request(`${RESULTS_PATH}?runId=${RUN_ID}`, resultsAuthInit("GET"));
    expect(response.status).toBe(200);
    const envelope = AnalysisResultsEnvelopeSchema.parse(await response.json());
    expect(envelope.state).toBe("ready");
    if (envelope.state !== "ready") throw new Error("expected ready");
    expect(envelope.cohort_effect?.state).toBe("ready");
    if (envelope.cohort_effect?.state !== "ready") throw new Error("expected ready cohort_effect");
    expect(envelope.cohort_effect.comparisons[0]?.buckets[0]).toMatchObject({
      status: "zero_variance",
      absolute_effect: 0,
      absolute_ci_lower: null,
      absolute_ci_upper: null,
    });
  });
});

describe("Experiment Results Retention primary cohort_effect", () => {
  it("returns HTTP 200 when the primary Metric is Retention", async () => {
    const fixture = retentionPrimaryRowsByPipe();
    const { app } = makeResultsHarness(fixture);
    const response = await app.request(`${RESULTS_PATH}?runId=${RUN_ID}`, resultsAuthInit("GET"));
    expect(response.status).toBe(200);
    const envelope = AnalysisResultsEnvelopeSchema.parse(await response.json());
    expect(envelope.state).toBe("ready");
  });
});

function zeroVarianceRowsByPipe(): RowsByPipe {
  const fixture = rowsByPipe();
  const exposures = [];
  const metricValues = [];
  for (const variant of ["control", "treatment"]) {
    for (let index = 0; index < 40; index += 1) {
      const targeting_key_hash = `${variant}_${index}`;
      exposures.push({
        app_id: APP_ID,
        environment_id: ENVIRONMENT_ID,
        id_type: "user",
        targeting_key_hash,
        run_id: RUN_ID,
        variant,
        first_exposure_ts: "2026-07-01T00:00:00.000Z",
        window_anchor: "2026-07-01T00:00:00.000Z",
      });
      metricValues.push({
        targeting_key_hash,
        run_id: RUN_ID,
        metric_id: "conversion",
        metric_type: "binomial",
        value: 0,
        in_window: 1,
      });
    }
  }
  fixture.analysis_deduped_exposures = exposures;
  fixture.analysis_metric_values_batch = metricValues;
  return fixture;
}

function retentionPrimaryRowsByPipe(): RowsByPipe {
  const fixture = zeroVarianceRowsByPipe();
  const run = fixture.analysis_run_inputs?.[0] as Record<string, unknown>;
  fixture.analysis_run_inputs = [
    {
      ...run,
      decision_family: JSON.stringify([{ metric_id: "d7_retained", variant: "treatment" }]),
      metric_query_config: JSON.stringify([
        {
          metric_id: "d7_retained",
          metric_type: "retention",
          event_definition_id: "event_definition_signup",
          event_field_name: null,
          window_offset_ms: 0,
          window_duration_ms: 86_400_000,
          horizon_start_ms: 0,
          horizon_end_ms: 86_400_000,
          cuped_lookback_ms: 604_800_000,
        },
      ]),
    },
  ];
  fixture.analysis_metric_values_batch = (fixture.analysis_metric_values_batch ?? []).map(
    (row) => ({
      ...(row as Record<string, unknown>),
      metric_id: "d7_retained",
      metric_type: "retention",
    }),
  );
  return fixture;
}
