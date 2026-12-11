import { describe, expect, it } from "vitest";
import type { User } from "./leaf-schemas-runtime";
import {
  APIKeySchema,
  ApprovalPolicyLevelSchema,
  approvalPolicyLevels,
  ClientKeySchema,
  EnvironmentPolicySchema,
  environmentPolicyLevels,
  reservedEnvironmentPolicyLevels,
} from "./leaf-schemas-runtime";

describe("Environment", () => {
  const allowPolicy = {
    variantAvailability: "allow",
    targetingRolloutValue: "allow",
    enabledState: "allow",
    startExperimentRun: "allow",
  } as const;

  it("derives Approval Policy levels while reserving approve from Environment writes", () => {
    expect(approvalPolicyLevels).toEqual([
      ...environmentPolicyLevels,
      ...reservedEnvironmentPolicyLevels,
    ]);
    expect(ApprovalPolicyLevelSchema.safeParse("approve").success).toBe(true);
    expect(
      EnvironmentPolicySchema.safeParse({ ...allowPolicy, enabledState: "approve" }).success,
    ).toBe(false);
  });
});

describe("User (WorkOS + membership, NOT a D1 PII table)", () => {
  it("carries no PII storage columns beyond the assembled identity fields", () => {
    // The User leaf is assembled from WorkOS profile + D1 membership rows; it is
    // not a D1 PII storage table. The inferred key set is exactly these fields —
    // no phone/name/address/etc. PII columns leak in.
    type Key = keyof User;
    type Allowed = "id" | "email" | "organizationId" | "role" | "createdAt";
    type Extra = Exclude<Key, Allowed>;
    const _assertNoExtra: Extra extends never ? true : never = true;
    expect(_assertNoExtra).toBe(true);
  });
});

describe("ClientKey (public)", () => {
  const validClientKey = {
    keyId: "ck_01",
    appId: "app_1",
    environmentId: "env_1",
    keyMaterial: "pk_live_public",
    isOriginOpen: true,
    createdAt: "2024-01-01T00:00:00Z",
  };

  it("rejects an API Key's scopes under .strict() (keeps the leaf disjoint from APIKey)", () => {
    expect(ClientKeySchema.safeParse({ ...validClientKey, scopes: ["flags:read"] }).success).toBe(
      false,
    );
  });
});

describe("APIKey (secret)", () => {
  const validApiKey = {
    keyId: "ak_01",
    appId: "app_1",
    environmentId: "env_1",
    scopes: ["flags:read", "experiments:write"],
    createdAt: "2024-01-01T00:00:00Z",
  };

  it("rejects an extra keyMaterial field under .strict() (no secret rides this shape)", () => {
    expect(APIKeySchema.safeParse({ ...validApiKey, keyMaterial: "sk_secret_raw" }).success).toBe(
      false,
    );
  });
});
