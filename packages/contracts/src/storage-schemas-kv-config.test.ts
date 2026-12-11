import { describe, expect, it } from "vitest";
import { CredentialCacheKVSchema, CredentialCacheKVSchemaV1 } from "./storage-schemas-kv";

const validCredentialCache = {
  appId: "app_1",
  environmentId: "env_prod",
  credentialSchemaVersion: 2 as const,
  organizationId: "org_1",
  kind: "api_key" as const,
  scopes: ["data-plane:evaluate", "data-plane:write"],
  revoked: false,
  cachedAt: "2024-01-01T00:00:00Z",
};

describe("CredentialCacheKVSchema", () => {
  it.each([null, "2026-10-17T12:00:00.000Z", "2026-10-17T12:00:00+02:00"])(
    "reads v3 expiry %s",
    (expiresAt) => {
      const entry = { ...validCredentialCache, credentialSchemaVersion: 3, expiresAt };
      expect(CredentialCacheKVSchema.parse(entry)).toMatchObject(entry);
    },
  );

  it.each(["unparseable expiry", "", "2026-10-17", "2026-10-17T12:00:00", 123])(
    "rejects malformed v3 expiry %s as an invalid credential blob",
    (expiresAt) => {
      expect(
        CredentialCacheKVSchema.safeParse({
          ...validCredentialCache,
          credentialSchemaVersion: 3,
          expiresAt,
        }).success,
      ).toBe(false);
    },
  );

  it("requires explicit expiry on v3 and forbids expiry on v2", () => {
    expect(
      CredentialCacheKVSchema.safeParse({
        ...validCredentialCache,
        credentialSchemaVersion: 3,
      }).success,
    ).toBe(false);
    expect(
      CredentialCacheKVSchema.safeParse({
        ...validCredentialCache,
        expiresAt: null,
      }).success,
    ).toBe(false);
  });

  it("preserves organization scope validation on v3", () => {
    expect(
      CredentialCacheKVSchema.safeParse({
        ...validCredentialCache,
        credentialSchemaVersion: 3,
        expiresAt: null,
        organizationId: null,
      }).success,
    ).toBe(false);
  });

  it("parses a valid api_key cache entry", () => {
    const c = CredentialCacheKVSchema.parse(validCredentialCache);
    expect(c.kind).toBe("api_key");
    expect(c.revoked).toBe(false);
  });

  it("parses a client_key cache entry", () => {
    const c = CredentialCacheKVSchema.parse({
      ...validCredentialCache,
      kind: "client_key",
      originAllowlist: ["https://app.example.test"],
      rateLimitRps: 25,
    });
    expect(c.kind).toBe("client_key");
    expect(c.originAllowlist).toEqual(["https://app.example.test"]);
    expect(c.rateLimitRps).toBe(25);
  });

  it("keeps the read-side cache field permissive for legacy numeric overrides", () => {
    expect(
      CredentialCacheKVSchema.safeParse({
        ...validCredentialCache,
        kind: "client_key",
        rateLimitRps: 80,
      }).success,
    ).toBe(true);
  });

  it("rejects an unknown credential kind", () => {
    expect(
      CredentialCacheKVSchema.safeParse({ ...validCredentialCache, kind: "oauth" }).success,
    ).toBe(false);
  });

  it("rejects a partial blob missing revoked (a revoke tombstone must be explicit)", () => {
    const { revoked: _revoked, ...partial } = validCredentialCache;
    expect(CredentialCacheKVSchema.safeParse(partial).success).toBe(false);
  });

  it("rejects an active cache entry without tenant scope", () => {
    expect(
      CredentialCacheKVSchema.safeParse({ ...validCredentialCache, organizationId: null }).success,
    ).toBe(false);
  });

  it("allows an unscoped revoke tombstone because it cannot authorize evaluation", () => {
    expect(
      CredentialCacheKVSchema.safeParse({
        ...validCredentialCache,
        organizationId: null,
        revoked: true,
      }).success,
    ).toBe(true);
  });

  it("does not accept a schema-v1 payload as a new write", () => {
    const { credentialSchemaVersion: _version, ...legacy } = validCredentialCache;
    expect(CredentialCacheKVSchema.safeParse(legacy).success).toBe(false);
  });

  it("keeps schema-v1 payload compatibility explicit at the reader schema", () => {
    const {
      credentialSchemaVersion: _version,
      organizationId: _organizationId,
      ...legacy
    } = validCredentialCache;
    expect(CredentialCacheKVSchemaV1.safeParse(legacy).success).toBe(true);
  });
});
