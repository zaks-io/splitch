import { describe, expect, it } from "vitest";
import { mapApprovedFlagConfigFailure } from "./map-approved-flag-config-failure";

describe("mapApprovedFlagConfigFailure", () => {
  it("keeps a winner Promotion pending when a Run starts before application", () => {
    const outcome = mapApprovedFlagConfigFailure(
      {
        ok: false,
        reason: "RUN_FROZEN",
        frozenFields: ["flagConfig.rollout"],
        currentRunId: "run_live",
        attemptedChange: "APPLY_APPROVED_FLAG_CONFIG",
      },
      "flag_1",
      "env_1",
      "experiment_winner_promote",
    );

    expect(outcome).toMatchObject({
      ok: false,
      targetState: "rolled_back",
      error: { code: "RUN_FROZEN" },
    });
    expect(outcome).not.toHaveProperty("unapplicable");
  });

  it("maps a Targeting Rule id conflict to VALIDATION_ERROR, not 500", () => {
    expect(
      mapApprovedFlagConfigFailure(
        {
          ok: false,
          reason: "TARGETING_RULE_ID_CONFLICT",
          targetingRules: [
            {
              id: "rule-admin",
              flagId: "flag_1",
              priority: 0,
              conditions: [{ attribute: "plan", operator: "eq", value: "pro" }],
              variantId: "var_1",
            },
            {
              id: "rule-admin",
              flagId: "flag_1",
              priority: 1,
              conditions: [{ attribute: "plan", operator: "eq", value: "pro" }],
              variantId: "var_1",
            },
          ],
        },
        "flag_1",
        "env_1",
      ),
    ).toMatchObject({
      ok: false,
      targetState: "rolled_back",
      error: {
        code: "VALIDATION_ERROR",
        details: {
          issues: [{ path: ["body", "targetingRules", "1", "id"] }],
        },
      },
    });
  });
});
