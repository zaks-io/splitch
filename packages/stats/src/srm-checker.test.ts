import { HealthMetricsSchema, SrmResultSchema } from "@splitch/contracts";
import { describe, expect, it } from "vitest";
import { checkSrmHealth } from "./srm-checker";
import { exposure, exposures, SRM_TEST_RUN_ID } from "./srm-checker-test-helpers";
import { estimateMetricArm } from "./variance-estimators";

const RUN_ID = SRM_TEST_RUN_ID;

describe("SRMChecker", () => {
  it("emits the strict S61 SRM and HealthMetrics contracts without chi2_stat", () => {
    const result = checkSrmHealth({
      run_id: RUN_ID,
      allocation: { control: 50, treatment: 50 },
      exposures: [...exposures("control", 120), ...exposures("treatment", 120)],
    });

    expect(SrmResultSchema.parse(result.srm).srm_is_mismatch).toBe(false);
    expect(HealthMetricsSchema.parse(result.health).low_n_warning).toBe(false);
    expect("chi2_stat" in result.srm).toBe(false);
  });

  it("uses the same deduped denominator as the variance path", () => {
    const duplicateRows = [
      exposure("control", "control_1"),
      exposure("control", "control_1"),
      exposure("control", "control_2"),
      exposure("treatment", "treatment_1"),
      exposure("treatment", "treatment_2"),
    ];
    const srm = checkSrmHealth({
      run_id: RUN_ID,
      allocation: { control: 50, treatment: 50 },
      exposures: duplicateRows,
    });
    const variance = estimateMetricArm({
      run_id: RUN_ID,
      metric_id: "conversion",
      metric_type: "binomial",
      variant: "control",
      exposures: duplicateRows,
      metric_values: [],
    });

    expect(srm.health.exposure_counts).toEqual({ control: 3, treatment: 2 });
    expect(srm.health.deduped_counts.control).toBe(variance.sample_size_n);
    expect(srm.health.deduped_counts).toEqual({ control: 2, treatment: 2 });
  });

  it("fires both activation guardrails when a gated Run has no Activations", () => {
    const result = checkSrmHealth({
      run_id: RUN_ID,
      allocation: { control: 50, treatment: 50 },
      exposures: [...exposures("control", 120), ...exposures("treatment", 120)],
      activation_rows: [],
    });

    expect(result.srm.activated_srm_p_value).toBe(0);
    expect(result.srm.activated_srm_mismatch).toBe(true);
    expect(result.srm.srm_sequential_threshold_crossed).toBeUndefined();
    expect(result.srm.activated_srm_sequential_threshold_crossed).toBeUndefined();
    expect(result.health.activation_rates).toEqual({ control: 0, treatment: 0 });
    expect(result.health.activation_balance_p_value).toBe(0);
    expect(result.health.activation_balance_mismatch).toBe(true);
  });

  it("marks the zero-Activation sentinel as mismatch without a sequential crossing under v2", () => {
    const result = checkSrmHealth({
      run_id: RUN_ID,
      allocation: { control: 50, treatment: 50 },
      exposures: [...exposures("control", 120), ...exposures("treatment", 120)],
      activation_rows: [],
      srm_procedure: "sequential_martingale",
    });

    expect(result.srm.activated_srm_mismatch).toBe(true);
    expect(result.srm.activated_srm_p_value).toBe(0);
    // Explicit field — never infer from p_value=0. Sentinel must not look like
    // a durable sequential crossing even when Exposure SRM itself crossed.
    expect(result.srm.activated_srm_sequential_threshold_crossed).toBe(false);
    expect(typeof result.srm.srm_sequential_threshold_crossed).toBe("boolean");
  });
});
