import { describe, expect, it } from "vitest";
import {
  DataPlaneEvaluateRequestSchema,
  DataPlaneEvaluateResponseSchema,
  PeekEvaluateResponseSchema,
} from "./wire-envelopes-core";

describe("DataPlaneEvaluateRequestSchema", () => {
  it("fails loud on a __proto__ attribute key instead of silently dropping it", () => {
    const input = JSON.parse(
      '{"flagKey":"feature-x","targetingKey":"user-1","idType":"user","attributes":{"__proto__":true,"plan":"pro"}}',
    ) as unknown;
    const parsed = DataPlaneEvaluateRequestSchema.safeParse(input);
    expect(parsed.success).toBe(false);
    if (parsed.success) {
      return;
    }
    expect(parsed.error.issues.some((issue) => issue.path.includes("__proto__"))).toBe(true);
  });
});

describe("DataPlaneEvaluateResponseSchema (non-revealing, strict)", () => {
  /**
   * The body is frozen because published SDKs inline this schema and parse
   * strictly: @splitch/sdk@0.2.0 swallows the resulting throw and serves the
   * caller's default, after the Worker already committed the Exposure. Adding a
   * key here silently corrupts every running Experiment, so arm labels and Run
   * ids ride response headers instead.
   */
  it("REJECTS every added field, including the arm label that rides x-variant-name", () => {
    for (const extra of [{ variantName: "treatment" }, { reason: "SPLIT" }, { salt: "abc" }]) {
      expect(DataPlaneEvaluateResponseSchema.safeParse({ variant: "on", ...extra }).success).toBe(
        false,
      );
    }
  });
});

describe("PeekEvaluateResponseSchema (API-Key-only, strict)", () => {
  it("rejects leaked reason metadata", () => {
    expect(PeekEvaluateResponseSchema.safeParse({ variant: "on", reason: "SPLIT" }).success).toBe(
      false,
    );
  });

  it("rejects null because peek fails loud instead of falling back", () => {
    expect(PeekEvaluateResponseSchema.safeParse({ variant: null }).success).toBe(false);
  });
});
