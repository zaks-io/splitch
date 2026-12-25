import { describe, expect, it } from "vitest";
import {
  CreateAppRequestSchema,
  CreateCredentialResponseSchema,
  CreateMetricRequestSchema,
  CredentialSchema,
  ListCredentialsResponseSchema,
  PatchMetricRequestSchema,
} from "./resource-envelopes-account";

describe("CreateMetricRequestSchema", () => {
  const common = { appId: "app_1", name: "Order", key: "order" };
  const direct = { ...common, eventDefinitionId: "event_definition_1" };
  const numerator = { metricId: "metric_1" };
  const denominator = { metricId: "metric_2" };
  const ratio = { ...common, kind: "ratio", numerator, denominator };

  it.each([{ kind: "binomial" }, { kind: "retention", horizonStartMs: 0, horizonEndMs: 1 }])(
    "rejects a field, operands and winsorization on $kind",
    (variant) => {
      const valid = { ...direct, ...variant };
      expect(CreateMetricRequestSchema.parse(valid)).toEqual(valid);
      for (const extra of [
        { eventFieldName: "amount" },
        { numerator },
        { denominator },
        { winsorize: false },
        { winsorizePct: 90 },
      ]) {
        expect(CreateMetricRequestSchema.safeParse({ ...valid, ...extra }).success).toBe(false);
      }
    },
  );

  it.each(["count", "revenue"])("requires a direct number field and no operands on %s", (kind) => {
    const valid = { ...direct, kind, eventFieldName: "amount" };
    expect(CreateMetricRequestSchema.parse(valid)).toEqual(valid);
    for (const invalid of [
      { ...direct, kind },
      { ...valid, numerator },
      { ...valid, denominator },
    ]) {
      expect(CreateMetricRequestSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it("requires two distinct bounded Metric references and no direct binding on Ratio", () => {
    expect(CreateMetricRequestSchema.parse(ratio)).toEqual(ratio);
    for (const invalid of [
      { ...ratio, numerator: undefined },
      { ...ratio, denominator: undefined },
      { ...ratio, numerator: denominator },
      { ...ratio, numerator: { metricId: "" } },
      { ...ratio, denominator: { metricId: "x".repeat(129) } },
      { ...ratio, numerator: { ...numerator, key: "extra" } },
      { ...ratio, eventDefinitionId: "event_definition_1" },
      { ...ratio, eventFieldName: "amount" },
    ]) {
      expect(CreateMetricRequestSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it("allows explicit engine defaults and leaves partial edits to the Worker", () => {
    const defaults = {
      winsorize: null,
      winsorizePct: null,
      horizonStartMs: null,
      horizonEndMs: null,
    };
    const binomial = { ...direct, ...defaults, kind: "binomial" };
    expect(CreateMetricRequestSchema.parse(binomial)).toEqual(binomial);
    for (const patch of [
      { kind: "count" },
      { numerator },
      { horizonEndMs: 100 },
      { eventDefinitionId: null, eventFieldName: null },
    ]) {
      expect(PatchMetricRequestSchema.parse(patch)).toEqual(patch);
    }
  });

  it.each([
    [0, 0],
    [2, 1],
    [-1, 1],
    [0.5, 1],
    [0, null],
  ])("rejects a Retention horizon from %s to %s", (horizonStartMs, horizonEndMs) => {
    expect(
      CreateMetricRequestSchema.safeParse({
        ...direct,
        kind: "retention",
        horizonStartMs,
        horizonEndMs,
      }).success,
    ).toBe(false);
  });

  it("requires a horizon on a Retention Metric and rejects one on binomial", () => {
    expect(
      CreateMetricRequestSchema.safeParse({
        appId: "app_1",
        name: "D7",
        key: "d7",
        kind: "retention",
        eventDefinitionId: "signed_up",
      }).success,
    ).toBe(false);
    expect(
      CreateMetricRequestSchema.parse({
        appId: "app_1",
        name: "D7",
        key: "d7",
        kind: "retention",
        eventDefinitionId: "signed_up",
        horizonStartMs: 0,
        horizonEndMs: 86_400_000,
      }).kind,
    ).toBe("retention");
    expect(
      CreateMetricRequestSchema.safeParse({
        appId: "app_1",
        name: "Signup",
        key: "signup",
        kind: "binomial",
        eventDefinitionId: "signed_up",
        horizonStartMs: 0,
        horizonEndMs: 86_400_000,
      }).success,
    ).toBe(false);
  });
});

describe("CreateAppRequestSchema", () => {
  it("rejects a key shaped like a canonical identifier", () => {
    // Selector lookups accept an App ID or an App key, and keys are unique per
    // Org only. A key of `app_<other tenant's id>` would otherwise be a usable
    // impersonation of another Org's App.
    // `checkout-`/`a` pin that App keys share the Organization slug shape
    // rather than a looser App-only rule the Panel form would disagree with.
    for (const key of [
      "app_01hxyz",
      "org_01hxyz",
      "Checkout",
      "check out",
      "",
      "a",
      "checkout-",
      "check--out",
    ]) {
      expect(CreateAppRequestSchema.safeParse({ name: "Checkout", key }).success).toBe(false);
    }
  });
});

const clientKeyLeaf = {
  keyId: "ck_1",
  appId: "app_1",
  environmentId: "env_dev",
  keyMaterial: "pk_public",
  isOriginOpen: true,
  createdAt: "2026-06-28T00:00:00.000Z",
};

const apiKeyLeaf = {
  keyId: "ak_1",
  appId: "app_1",
  environmentId: "env_dev",
  scopes: ["flags:read"],
  createdAt: "2026-06-28T00:00:00.000Z",
};

// An API-key-shaped object that ALSO carries a secret `keyMaterial`. Before both
// credential leaves were `.strict()`, the union absorbed this into the public
// ClientKey member with `keyMaterial` surviving in the output — a secret leak.
const secretBearingApiKeyShape = {
  keyId: "ak_1",
  appId: "app_1",
  environmentId: "env_dev",
  scopes: ["flags:read"],
  keyMaterial: "sk_SECRET",
  createdAt: "2026-06-28T00:00:00.000Z",
};

describe("Credential responses", () => {
  it("CreateCredentialResponse carries the credential leaf + raw value", () => {
    const res = CreateCredentialResponseSchema.parse({
      credential: apiKeyLeaf,
      value: "sk_raw_secret",
    });
    expect(res.value).toBe("sk_raw_secret");
  });

  it("CredentialSchema parses a valid API key as the APIKey member (no keyMaterial)", () => {
    const cred = CredentialSchema.parse(apiKeyLeaf);
    expect("keyMaterial" in cred).toBe(false);
    expect("scopes" in cred).toBe(true);
  });

  it("CredentialSchema parses a valid Client key with public keyMaterial", () => {
    const cred = CredentialSchema.parse(clientKeyLeaf);
    expect("keyMaterial" in cred && cred.keyMaterial).toBe("pk_public");
  });

  it("ListCredentialsResponse parses a mix of API and Client keys", () => {
    const res = ListCredentialsResponseSchema.parse({
      items: [apiKeyLeaf, clientKeyLeaf],
      readLimit: 200,
      readTruncated: false,
      cursor: null,
    });
    expect(res.items).toHaveLength(2);
  });

  it("ListCredentialsResponse rejects a list that omits its own bound", () => {
    expect(
      ListCredentialsResponseSchema.safeParse({ items: [apiKeyLeaf, clientKeyLeaf] }).success,
    ).toBe(false);
  });

  it("CredentialSchema REJECTS a secret-bearing API-key-shaped object (no leak)", () => {
    expect(CredentialSchema.safeParse(secretBearingApiKeyShape).success).toBe(false);
  });

  it("ListCredentialsResponse REJECTS a secret-bearing API-key-shaped item (no leak)", () => {
    expect(
      ListCredentialsResponseSchema.safeParse({
        items: [secretBearingApiKeyShape],
        readLimit: 200,
        readTruncated: false,
        cursor: null,
      }).success,
    ).toBe(false);
  });

  it("rejects an item matching neither credential leaf (closed union)", () => {
    expect(
      ListCredentialsResponseSchema.safeParse({
        items: [{ appId: "app_1", environmentId: "env_dev" }],
        readLimit: 200,
        readTruncated: false,
        cursor: null,
      }).success,
    ).toBe(false);
  });
});
