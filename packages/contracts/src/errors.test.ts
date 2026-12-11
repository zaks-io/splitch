import { describe, expect, it } from "vitest";
import { errorCodes } from "./error-code";
import { errorStatusByCode, httpStatusForError } from "./error-status";
import { ErrorResponseSchema } from "./errors";
import { DecisionFailureSchema } from "./experiment-conclusion-errors";

describe("Selector ambiguity ErrorResponse", () => {
  it("requires two fully identified membership-bounded candidates", () => {
    const candidate = { orgSlug: "alpha", appId: "app_a", appSlug: "neuron" };
    expect(
      ErrorResponseSchema.safeParse({
        code: "SELECTOR_AMBIGUOUS",
        message: "App selector is ambiguous",
        details: {
          recommendedAction: "USE_CANONICAL_ID",
          candidates: [candidate, { ...candidate, orgSlug: "beta", appId: "app_b" }],
        },
      }).success,
    ).toBe(true);
    expect(
      ErrorResponseSchema.safeParse({
        code: "SELECTOR_AMBIGUOUS",
        message: "App selector is ambiguous",
        details: { recommendedAction: "USE_CANONICAL_ID", candidates: [candidate] },
      }).success,
    ).toBe(false);
  });
});

describe("ErrorResponse contract", () => {
  it("parses a structured-detail error and narrows details by code", () => {
    const parsed = ErrorResponseSchema.parse({
      code: "RUN_FROZEN",
      message: "allocation is frozen on the running Run",
      details: {
        frozenFields: ["allocation"],
        currentRunId: "run_01",
        attemptedChange: "allocation",
        recommendedAction: "CREATE_NEW_RUN",
      },
    });

    if (parsed.code === "RUN_FROZEN") {
      expect(parsed.details.recommendedAction).toBe("CREATE_NEW_RUN");
    } else {
      throw new Error("discriminant did not narrow to RUN_FROZEN");
    }
  });

  it("names Targeting Rules on a Variant-delete RESOURCE_NOT_EMPTY", () => {
    const parsed = ErrorResponseSchema.parse({
      code: "RESOURCE_NOT_EMPTY",
      message:
        "Targeting Rules still reference this Variant (rule_prod); remove or retarget them before deleting it",
      details: {
        resourceType: "variant",
        resourceId: "treatment",
        childType: "flag-targeting-rules",
        childCount: 1,
        attemptedOp: "DELETE_VARIANT",
        targetingRuleIds: ["rule_prod"],
        targetingRules: [{ id: "rule_prod", environmentId: "env_prod" }],
      },
    });

    if (parsed.code !== "RESOURCE_NOT_EMPTY") {
      throw new Error("discriminant did not narrow to RESOURCE_NOT_EMPTY");
    }
    expect(parsed.details.targetingRuleIds).toEqual(["rule_prod"]);
    expect(parsed.details.targetingRules).toEqual([{ id: "rule_prod", environmentId: "env_prod" }]);
  });

  it("rejects a Variant-delete RESOURCE_NOT_EMPTY that names no Targeting Rules", () => {
    expect(
      ErrorResponseSchema.safeParse({
        code: "RESOURCE_NOT_EMPTY",
        message: "Targeting Rules still reference this Variant",
        details: {
          resourceType: "variant",
          resourceId: "treatment",
          childType: "flag-targeting-rules",
          childCount: 1,
          attemptedOp: "DELETE_VARIANT",
          targetingRuleIds: [],
        },
      }).success,
    ).toBe(false);
  });

  it("rejects a known code carrying the wrong detail shape", () => {
    const result = ErrorResponseSchema.safeParse({
      code: "RATE_LIMITED",
      message: "slow down",
      details: { nope: true },
    });
    expect(result.success).toBe(false);
  });

  it("rejects a last-owner refusal that names both ownership tiers", () => {
    const result = ErrorResponseSchema.safeParse({
      code: "LAST_OWNER_REQUIRED",
      message: "one owner must remain",
      details: { orgId: "org_1", appId: "app_1" },
    });

    expect(result.success).toBe(false);
  });

  it("keeps decision failures on the shipped gate check ids", () => {
    const parsed = DecisionFailureSchema.parse({
      code: "DECISION_CONTROL_IDENTITY_INVALID",
      checkIds: ["control_identity"],
      details: {
        controlVariantId: "var_control",
        frozenVariantNames: ["control", "winner"],
        reason: "absent_from_frozen_variant_set",
      },
    });

    expect(parsed.checkIds).toEqual(["control_identity"]);
    expect(
      DecisionFailureSchema.safeParse({
        code: "DECISION_GUARDRAIL_BREACHED",
        checkIds: ["guardrail"],
        details: {},
      }).success,
    ).toBe(false);
  });
});

describe("HTTP status map", () => {
  it("maps every ErrorCode to a status", () => {
    for (const code of errorCodes) {
      expect(typeof errorStatusByCode[code]).toBe("number");
      expect(httpStatusForError(code)).toBe(errorStatusByCode[code]);
    }
  });

  it("has no status entries for codes outside the enum", () => {
    const mapped = Object.keys(errorStatusByCode).sort();
    const declared = [...errorCodes].sort();
    expect(mapped).toEqual(declared);
  });
});
