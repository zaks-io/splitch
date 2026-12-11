import { describe, expect, it } from "vitest";
import {
  MetricQueryConfigSchema,
  PerEntityMetricRowSchema,
  StatsInputSchema,
} from "./stats-input-contract";

describe("MetricQueryConfigSchema", () => {
  const window = { window_duration_ms: 1_000, cuped_lookback_ms: 2_000 };

  it("freezes Count and Revenue numeric fields", () => {
    expect(
      MetricQueryConfigSchema.parse({
        ...window,
        metric_id: "metric_cost",
        metric_type: "revenue",
        event_definition_id: "event_llm_call",
        event_field_name: "cost",
      }),
    ).toMatchObject({ event_field_name: "cost" });
    expect(
      MetricQueryConfigSchema.safeParse({
        ...window,
        metric_id: "metric_cost",
        metric_type: "revenue",
        event_definition_id: "event_llm_call",
      }).success,
    ).toBe(false);
  });

  it("freezes distinct non-Ratio source bindings as one Ratio config", () => {
    expect(
      MetricQueryConfigSchema.safeParse({
        ...window,
        metric_id: "metric_cost_per_token",
        metric_type: "ratio",
        numerator: {
          metric_id: "metric_cost",
          metric_type: "revenue",
          event_definition_id: "event_llm_call",
          event_field_name: "cost",
        },
        denominator: {
          metric_id: "metric_tokens",
          metric_type: "count",
          event_definition_id: "event_llm_call",
          event_field_name: "tokens",
        },
      }).success,
    ).toBe(true);
  });
});

const exposureRow = {
  app_id: "app_1",
  targeting_key_hash: "tkh_1",
  environment_id: "env_1",
  id_type: "user",
  run_id: "run_1",
  variant: "treatment",
  first_exposure_ts: "2026-07-01T00:00:00.000Z",
  first_ingest_ts: "2026-07-01T00:00:00.000Z",
  window_anchor: "2026-07-01T00:00:00.000Z",
  dimension_values: { country: "US" },
};

const metricRow = {
  targeting_key_hash: "tkh_1",
  run_id: "run_1",
  metric_id: "metric_1",
  metric_type: "binomial",
  value: 1,
  in_window: true,
};

const decisionFamilyMember = {
  metric_id: "metric_1",
  variant: "treatment",
};

const statsInput = {
  run_id: "run_1",
  allocation: { control: 50, treatment: 50 },
  control_variant: "control",
  decision_family: [decisionFamilyMember],
  guardrail_decisions: [],
  exposures: [exposureRow],
  metric_values: [metricRow],
  dimensions: [{ dimension_id: "country", class: "secondary", values: ["US"] }],
};

function omitField(input: Record<string, unknown>, field: string): Record<string, unknown> {
  const copy = { ...input };
  delete copy[field];
  return copy;
}

describe("PerEntityMetricRowSchema", () => {
  it.each(["num_value", "denom_value"])("rejects a missing Ratio %s field", (field) => {
    expect(
      PerEntityMetricRowSchema.safeParse(
        omitField(
          {
            ...metricRow,
            metric_type: "ratio",
            num_value: 3,
            denom_value: 4,
          },
          field,
        ),
      ).success,
    ).toBe(false);
  });

  it("requires Ratio numerator and denominator values but allows a zero denominator", () => {
    expect(
      PerEntityMetricRowSchema.parse({
        ...metricRow,
        metric_type: "ratio",
        value: 0,
        num_value: 3,
        denom_value: 0,
      }).denom_value,
    ).toBe(0);

    expect(
      PerEntityMetricRowSchema.safeParse({
        ...metricRow,
        metric_type: "ratio",
        num_value: 3,
      }).success,
    ).toBe(false);

    expect(
      PerEntityMetricRowSchema.safeParse({
        ...metricRow,
        metric_type: "ratio",
        denom_value: 4,
      }).success,
    ).toBe(false);
  });
});

describe("StatsInputSchema", () => {
  it("requires sample_size_locked for fixed horizon input", () => {
    expect(
      StatsInputSchema.safeParse({
        ...statsInput,
        horizon: "fixed",
      }).success,
    ).toBe(false);

    expect(
      StatsInputSchema.safeParse({
        ...statsInput,
        horizon: "fixed",
        sample_size_locked: 1000,
      }).success,
    ).toBe(true);
  });

  it("requires allocation to sum to 100", () => {
    expect(
      StatsInputSchema.safeParse({
        ...statsInput,
        allocation: { control: 60, treatment: 60 },
      }).success,
    ).toBe(false);
  });
});
