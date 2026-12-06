import { describe, expect, it } from "vitest";
import { summarizeRunAttention } from "./run-attention-summary";
import { overviewStats } from "./run-attention-test-fixture";

const sequential = { horizon: "sequential", sampleSizeLocked: null };

describe("Analysis Run attention summaries", () => {
  it("shares SRM and Guardrail interpretation and includes all reasons at once", () => {
    const stats = overviewStats({
      deduped: { treatment: 2_100, control: 1_900 },
      guardrail: true,
      multipleRate: 0.01,
      significant: true,
    });
    const input = { ...stats, srm: { ...stats.srm, activated_srm_mismatch: true } };
    expect(summarizeRunAttention(input, { horizon: "fixed", sampleSizeLocked: 4_000 })).toEqual({
      state: "ready",
      srm: true,
      guardrail: true,
      multipleAssignment: true,
      significanceReached: true,
      horizonReached: true,
    });
  });

  it("uses the locked decision family and fixed horizon only", () => {
    const stats = overviewStats({
      deduped: { control: 501, treatment: 499 },
      significant: true,
      multipleRate: 0.0099,
    });
    const input = {
      ...stats,
      arm_results: stats.arm_results.map((arm) => ({ ...arm, in_bh_family: false })),
    };
    expect(summarizeRunAttention(input, { horizon: "fixed", sampleSizeLocked: 1_001 })).toEqual({
      state: "ready",
      srm: false,
      guardrail: false,
      multipleAssignment: false,
      significanceReached: false,
      horizonReached: false,
    });
    expect(summarizeRunAttention(stats, sequential)).toMatchObject({
      significanceReached: true,
      horizonReached: false,
    });
    expect(
      summarizeRunAttention(
        {
          ...stats,
          health: { ...stats.health, activation_balance_mismatch: true },
        },
        sequential,
      ),
    ).toMatchObject({ srm: true });
  });
});
