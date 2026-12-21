import { describe, expect, it } from "vitest";
import { readySummary } from "./attention-rollup-fixture";
import { classifyOverviewExperiments } from "./overview-attention";

describe("classifyOverviewExperiments", () => {
  it("renders every decision and failure reported by Analysis for the same Run", () => {
    const ref = { id: "exp_attention", name: "Checkout", runId: "run_attention" };
    const classification = classifyOverviewExperiments([
      {
        ...ref,
        summary: readySummary({
          significanceReached: true,
          horizonReached: true,
          srm: true,
          guardrail: true,
          multipleAssignment: true,
        }),
      },
    ]);

    expect(classification).toEqual({
      needingDecision: [{ ...ref, reasons: ["significance_reached", "horizon_reached"] }],
      failing: [
        {
          ...ref,
          reasons: ["srm_firing", "guardrail_breached", "multiple_assignment_quarantine"],
        },
      ],
      noData: [],
    });
  });

  it("reports a collecting Run in noData", () => {
    const ref = { id: "exp_new", name: "Checkout", runId: "run_new" };
    expect(classifyOverviewExperiments([{ ...ref, summary: { state: "no_data" } }])).toEqual({
      needingDecision: [],
      failing: [],
      noData: [ref],
    });
  });
});
