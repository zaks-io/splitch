import { describe, expect, it } from "vitest";
import { ResolutionDetailsSchema } from "./leaf-schemas-runtime";

describe("ResolutionDetailsSchema", () => {
  it("parses an API-key TARGETING_MATCH result with ruleId", () => {
    const d = ResolutionDetailsSchema.parse({
      value: "on",
      variantName: "treatment",
      reason: "TARGETING_MATCH",
      ruleId: "rule-enterprise",
    });
    expect(d.reason).toBe("TARGETING_MATCH");
    expect(d.ruleId).toBe("rule-enterprise");
  });

  it("requires errorCode when reason is ERROR (ADR-0036 fail-loud)", () => {
    const d = ResolutionDetailsSchema.parse({
      value: false,
      variantName: null,
      reason: "ERROR",
      errorCode: "FLAG_NOT_FOUND",
      errorMessage: "no such flag",
    });
    expect(d.errorCode).toBe("FLAG_NOT_FOUND");
  });

  it("rejects an ERROR result missing errorCode (no silent default)", () => {
    expect(
      ResolutionDetailsSchema.safeParse({
        value: false,
        variantName: null,
        reason: "ERROR",
      }).success,
    ).toBe(false);
  });

  it("rejects an unknown errorCode value", () => {
    expect(
      ResolutionDetailsSchema.safeParse({
        value: false,
        variantName: null,
        reason: "ERROR",
        errorCode: "NOT_A_REAL_CODE",
      }).success,
    ).toBe(false);
  });

  it("rejects errorCode present on a non-ERROR reason", () => {
    expect(
      ResolutionDetailsSchema.safeParse({
        value: "on",
        variantName: "treatment",
        reason: "SPLIT",
        errorCode: "FLAG_NOT_FOUND",
      }).success,
    ).toBe(false);
  });

  it("rejects errorMessage present on a non-ERROR reason", () => {
    expect(
      ResolutionDetailsSchema.safeParse({
        value: "on",
        variantName: "treatment",
        reason: "DEFAULT",
        errorMessage: "stray message",
      }).success,
    ).toBe(false);
  });

  it("requires ruleId on TARGETING_MATCH", () => {
    expect(
      ResolutionDetailsSchema.safeParse({
        value: "on",
        variantName: "treatment",
        reason: "TARGETING_MATCH",
      }).success,
    ).toBe(false);
  });

  it("rejects ruleId on non-TARGETING_MATCH reasons", () => {
    expect(
      ResolutionDetailsSchema.safeParse({
        value: "on",
        variantName: "treatment",
        reason: "SPLIT",
        ruleId: "rule-enterprise",
      }).success,
    ).toBe(false);
  });
});
