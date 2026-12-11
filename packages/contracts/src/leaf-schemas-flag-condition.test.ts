import { describe, expect, it } from "vitest";
import {
  ConditionOperatorSchema,
  ConditionSchema,
  PercentageRolloutSchema,
} from "./leaf-schemas-flag";

const validCondition = {
  attribute: "plan",
  operator: "eq" as const,
  value: "enterprise",
};

const validConditionIn = {
  attribute: "country",
  operator: "in" as const,
  value: ["US", "CA"],
};

describe("ConditionOperatorSchema", () => {
  it.each(["segment_in", "segment_not_in"])("rejects runtime Segment operator %s", (operator) => {
    expect(ConditionOperatorSchema.safeParse(operator).success).toBe(false);
  });
});

describe("ConditionSchema", () => {
  it("parses an array-value condition with 'in'", () => {
    const c = ConditionSchema.parse(validConditionIn);
    expect(c.operator).toBe("in");
    expect(Array.isArray(c.value)).toBe(true);
  });

  it("rejects 'in' operator with a non-array value", () => {
    expect(ConditionSchema.safeParse({ ...validConditionIn, value: "US" }).success).toBe(false);
  });

  it("rejects 'not_in' operator with a non-array value", () => {
    expect(
      ConditionSchema.safeParse({
        attribute: "country",
        operator: "not_in",
        value: "US",
      }).success,
    ).toBe(false);
  });

  it("strips an unknown field so retained storage rows stay readable", () => {
    const result = ConditionSchema.safeParse({ ...validCondition, extra: true });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toEqual(validCondition);
  });

  it("accepts historically long attribute and value strings", () => {
    const result = ConditionSchema.safeParse({
      attribute: "a".repeat(400),
      operator: "eq",
      value: "v".repeat(4000),
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.attribute).toHaveLength(400);
    expect(result.data.value).toHaveLength(4000);
  });

  it("rejects null or object elements inside an array Condition value", () => {
    expect(
      ConditionSchema.safeParse({
        attribute: "plan",
        operator: "in",
        value: [null, "paid"],
      }).success,
    ).toBe(false);
    expect(
      ConditionSchema.safeParse({
        attribute: "plan",
        operator: "in",
        value: [{ nested: true }],
      }).success,
    ).toBe(false);
  });
});

describe("PercentageRolloutSchema", () => {
  it("rejects unknown keys rather than stripping them", () => {
    // A stored rollout with an extra key came from a writer we do not know about.
    // Stripping it would carry a shape we never validated into evaluation (ADR-0036).
    expect(
      PercentageRolloutSchema.safeParse({ percentage: 50, salt: "s", variantName: "treatment" })
        .success,
    ).toBe(false);
  });
});
