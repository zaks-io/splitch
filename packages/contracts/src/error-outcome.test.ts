import { describe, expect, it } from "vitest";
import { errorCodes } from "./error-code";
import { errorOutcomeByCode, errorOutcomes, presentErrorResponse } from "./error-outcome";
import { ErrorResponseSchema } from "./errors";

describe("error outcome class", () => {
  it("maps every ErrorCode to exactly one outcome class", () => {
    expect(Object.keys(errorOutcomeByCode).sort()).toEqual([...errorCodes].sort());
    for (const code of errorCodes) {
      expect(errorOutcomes).toContain(errorOutcomeByCode[code]);
    }
  });

  it("stamps outcome from the code map without a second remedy field", () => {
    const parsed = ErrorResponseSchema.parse({
      code: "SCOPE_UNRESOLVED",
      message: "App scope is unresolved. Call context_use or pass appId explicitly.",
      details: { parameter: "appId", resource: "App" },
    });
    expect(presentErrorResponse(parsed)).toEqual({
      ...parsed,
      outcome: "user_action_required",
    });
  });
});
