import assert from "node:assert/strict";
import test from "node:test";
import {
  assertBalancedExperimentResults,
  SIMULATION_VARIANTS,
} from "./dark-launch/experiment-simulation-assertions.mjs";

const METRIC = "metric_outcome";

function results(edit = (rows) => rows) {
  const counts = Object.fromEntries(SIMULATION_VARIANTS.map((variant) => [variant, 4]));
  const rows = SIMULATION_VARIANTS.map((variant) => ({
    metric_id: METRIC,
    variant,
    sample_size_n: 4,
    point_estimate: 1,
    relative_lift_pct: variant === "control" ? null : 0,
  }));
  return {
    state: "ready",
    stats: {
      arm_results: edit(rows),
      health: {
        activation_rates: null,
        deduped_counts: counts,
        exposure_counts: counts,
        multiple_count: 0,
      },
      srm: { observed_counts: counts },
    },
  };
}

test("balanced Results carry the Control baseline and every Treatment", () => {
  assertBalancedExperimentResults(results(), METRIC);
});

for (const [name, edit, expected] of [
  ["a missing Control row", (rows) => rows.slice(1), /expected 3 Metric results, got 2/],
  ["a missing Treatment row", (rows) => rows.slice(0, 2), /expected 3 Metric results, got 2/],
  [
    "a duplicate in place of a Treatment",
    (rows) => [rows[0], rows[1], rows[1]],
    /unexpected Metric result for candidate-b/,
  ],
  [
    "a wrong Control estimate",
    (rows) => [{ ...rows[0], point_estimate: 0 }, ...rows.slice(1)],
    /unexpected Metric result for control/,
  ],
  [
    "a Control compared with itself",
    (rows) => [{ ...rows[0], relative_lift_pct: 0 }, ...rows.slice(1)],
    /Control was compared with itself/,
  ],
]) {
  test(`balanced Results refuse ${name}`, () => {
    assert.throws(() => assertBalancedExperimentResults(results(edit), METRIC), expected);
  });
}
