import { describe, expect, it } from "vitest";
import { ExposureBatchResponseSchema } from "./exposures-wire";

describe("ExposureBatchResponseSchema", () => {
  it("requires code only when status is rejected", () => {
    expect(
      ExposureBatchResponseSchema.safeParse({
        results: [
          {
            exposureId: "550e8400-e29b-41d4-a716-446655440000",
            status: "accepted",
            code: null,
          },
        ],
      }).success,
    ).toBe(true);
    expect(
      ExposureBatchResponseSchema.safeParse({
        results: [
          {
            exposureId: "550e8400-e29b-41d4-a716-446655440000",
            status: "rejected",
            code: "EXPOSURE_TICKET_INVALID",
          },
        ],
      }).success,
    ).toBe(true);
    expect(
      ExposureBatchResponseSchema.safeParse({
        results: [
          {
            exposureId: "550e8400-e29b-41d4-a716-446655440000",
            status: "accepted",
            code: "EXPOSURE_TICKET_INVALID",
          },
        ],
      }).success,
    ).toBe(false);
  });
});
