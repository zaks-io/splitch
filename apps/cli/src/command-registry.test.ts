import { routeRegistry } from "@splitch/sdk/control-plane";
import { describe, expect, it } from "vitest";
import {
  allCliParityOperationIds,
  allMcpParityOperationIds,
  CLI_COMMANDS,
  commandSupportsConfirm,
  findCommand,
} from "./command-registry.js";

describe("cli command parity", () => {
  it("maps every MCP tool operationId to a CLI command path", () => {
    const mcpIds = allMcpParityOperationIds();
    expect(
      allCliParityOperationIds()
        .filter((operationId) => mcpIds.includes(operationId))
        .sort(),
    ).toEqual([...mcpIds].sort());
    expect(findCommand(["flags", "list"])).toMatchObject({
      operationId: "principal_flags_list",
      alternateOperationIds: ["flags_list"],
    });
  });

  it("wires --confirm on every APPROVAL_REVIEW_REQUIRED operation except DELETE (SPL-455)", () => {
    const approvalReviewRequired = new Set(
      routeRegistry
        .filter((route) => route.errors.includes("APPROVAL_REVIEW_REQUIRED"))
        .map((route) => route.operationId),
    );
    // DELETE carries no body, so --confirm cannot send an inline review. The
    // handler hardcodes inlineReview: false; the Approval idempotency key is
    // the header the registrar already requires.
    const confirmExempt = ["flags_delete", "flag_variants_delete"] as const;

    const expectedConfirm = new Set(
      [...approvalReviewRequired].filter(
        (operationId) => !confirmExempt.includes(operationId as (typeof confirmExempt)[number]),
      ),
    );
    const actualConfirm = new Set(
      CLI_COMMANDS.filter((command) => command.kind === "api" && command.supportsConfirm).map(
        (command) => command.operationId,
      ),
    );
    expect(actualConfirm).toEqual(expectedConfirm);
    for (const operationId of expectedConfirm) {
      expect(commandSupportsConfirm(operationId)).toBe(true);
    }
    for (const operationId of confirmExempt) {
      expect(commandSupportsConfirm(operationId)).toBe(false);
    }
  });
});
