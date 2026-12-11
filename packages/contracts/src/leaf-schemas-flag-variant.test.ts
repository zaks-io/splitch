import { flagResourceFixture } from "@splitch/contracts/testing";
import { describe, expect, it } from "vitest";
import {
  FlagSchema,
  ResolvedTargetingRuleSchema,
  TargetingRuleSchema,
  VariantSchema,
} from "./leaf-schemas-flag";

const validCondition = {
  attribute: "plan",
  operator: "eq" as const,
  value: "enterprise",
};

const validVariant = {
  id: "var_1",
  name: "control",
  value: false,
};

const validTargetingRule = {
  id: "tr_1",
  flagId: "flag_1",
  priority: 0,
  conditions: [validCondition],
  variantId: "var_1",
};

const validFlag = flagResourceFixture({
  id: "flag_1",
  appId: "app_1",
  key: "feature-x",
  name: "Feature X",
  schema: null,
  variants: [validVariant, { id: "var_2", name: "treatment", value: "on" }],
  createdAt: "2024-01-01T00:00:00Z",
  updatedAt: "2024-01-02T00:00:00Z",
});

describe("VariantSchema", () => {
  it("accepts historically long names, strings, and nested objects", () => {
    const deep = { a: { b: { c: { d: { e: { f: { g: { h: { i: "deep" } } } } } } } } };
    const result = VariantSchema.safeParse({
      id: "v",
      name: "n".repeat(400),
      value: "s".repeat(5000),
      description: "d".repeat(4000),
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.name).toHaveLength(400);
    expect(result.data.value).toHaveLength(5000);
    expect(VariantSchema.safeParse({ id: "v", name: "nested", value: deep }).success).toBe(true);
  });

  it("rejects null as value (not in the union)", () => {
    expect(VariantSchema.safeParse({ id: "v", name: "t", value: null }).success).toBe(false);
  });
});

describe("TargetingRuleSchema", () => {
  it("accepts a Segment-only authoring rule", () => {
    expect(
      TargetingRuleSchema.parse({
        ...validTargetingRule,
        conditions: [],
        segmentId: "segment_enterprise",
      }),
    ).toMatchObject({ segmentId: "segment_enterprise", conditions: [] });
  });

  it("rejects an authoring rule without direct Conditions or a Segment", () => {
    expect(TargetingRuleSchema.safeParse({ ...validTargetingRule, conditions: [] }).success).toBe(
      false,
    );
  });

  it("keeps Segment references and empty Conditions out of resolved rules", () => {
    expect(
      ResolvedTargetingRuleSchema.safeParse({
        ...validTargetingRule,
        segmentId: "segment_enterprise",
      }).success,
    ).toBe(false);
    expect(
      ResolvedTargetingRuleSchema.safeParse({ ...validTargetingRule, conditions: [] }).success,
    ).toBe(false);
  });
});

describe("FlagSchema", () => {
  it("accepts a historically long Flag name and Variant catalog", () => {
    const result = FlagSchema.safeParse({
      ...validFlag,
      name: "n".repeat(400),
      variants: [{ id: "var_1", name: "control", value: "s".repeat(5000) }],
      defaultVariantId: "var_1",
      lifecycleClass: "unclassified",
      owner: null,
      expiresAt: null,
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.name).toHaveLength(400);
    expect(result.data.variants[0]?.value).toHaveLength(5000);
  });

  it("rejects per-Environment config fields", () => {
    expect(
      FlagSchema.safeParse({
        ...validFlag,
        environmentId: "env_prod",
        enabled: true,
        availableVariantNames: ["control"],
        targetingRules: [validTargetingRule],
      }).success,
    ).toBe(false);
  });
});
