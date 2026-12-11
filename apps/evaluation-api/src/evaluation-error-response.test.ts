import type { ErrorCode, ErrorResponse } from "@splitch/contracts";
import { ErrorResponseSchema } from "@splitch/contracts";
import { describe, expect, it } from "vitest";
import { errorDisclosureForKind, errorResponse } from "./evaluation-error-response";

const PUBLIC_VALIDATION_VARIANTS: readonly ErrorResponse[] = [
  errorResponse("VALIDATION_ERROR", "Idempotency-Key is required for Evaluation usage"),
  errorResponse(
    "VALIDATION_ERROR",
    'Evaluation idType "user" does not match Experiment targetingKeyType "workspace"',
  ),
  errorResponse("VALIDATION_ERROR", 'Invalid regex condition "(unclosed"'),
];

describe("evaluation-error-response public disclosure", () => {
  it("keeps the public VALIDATION_ERROR variants non-revealing", () => {
    expect(
      PUBLIC_VALIDATION_VARIANTS.map((shape) => ErrorResponseSchema.parse(shape)),
    ).toMatchInlineSnapshot(`
      [
        {
          "code": "VALIDATION_ERROR",
          "details": {
            "issues": [],
          },
          "message": "Idempotency-Key is required for Evaluation usage",
        },
        {
          "code": "VALIDATION_ERROR",
          "details": {
            "issues": [],
          },
          "message": "idType does not match the Experiment",
        },
        {
          "code": "VALIDATION_ERROR",
          "details": {
            "issues": [],
          },
          "message": "request is invalid",
        },
      ]
    `);
  });

  it("never returns a configured regex or Experiment Entity type to a Client Key", () => {
    const leaked: Array<[ErrorCode, string]> = [
      ["INTERNAL_SERVER_ERROR", 'Invalid regex condition "(unclosed"'],
      [
        "VALIDATION_ERROR",
        'Evaluation idType "user" does not match Experiment targetingKeyType "workspace"',
      ],
    ];
    for (const [code, message] of leaked) {
      const body = JSON.stringify(errorResponse(code, message));
      expect(body).not.toContain("(unclosed");
      expect(body).not.toContain("workspace");
      expect(body).not.toContain("targetingKeyType");
    }
  });

  it("keeps trusted VALIDATION_ERROR diagnostics on the API Key path", () => {
    const message =
      'Evaluation idType "user" does not match Experiment targetingKeyType "workspace"';
    expect(errorResponse("VALIDATION_ERROR", message, { disclosure: "trusted" }).message).toBe(
      message,
    );
    expect(errorDisclosureForKind("api-key")).toBe("trusted");
    expect(errorDisclosureForKind("client-key")).toBe("public");
  });
});
