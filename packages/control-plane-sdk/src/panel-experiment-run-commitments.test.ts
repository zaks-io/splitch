import { describe, expect, it } from "vitest";
import { parsePanelRunCommitments } from "./panel-experiment-run-commitments";

describe("parsePanelRunCommitments", () => {
  it("parses frozen Run commitment fields", () => {
    expect(
      parsePanelRunCommitments({
        analysisVersion: "analysis-v2",
        targetNSource: "caller",
        plannedDurationDays: 10,
        plannedDurationOverrideReason: "holiday code freeze",
      }),
    ).toEqual({
      ok: true,
      value: {
        analysisVersion: "analysis-v2",
        targetNSource: "caller",
        plannedDurationDays: 10,
        plannedDurationOverrideReason: "holiday code freeze",
      },
    });
  });

  it("parses legacy Run commitment nulls without inventing values", () => {
    expect(
      parsePanelRunCommitments({
        analysisVersion: null,
        targetNSource: null,
        plannedDurationDays: null,
        plannedDurationOverrideReason: null,
      }),
    ).toEqual({
      ok: true,
      value: {
        analysisVersion: null,
        targetNSource: null,
        plannedDurationDays: null,
        plannedDurationOverrideReason: null,
      },
    });
  });

  it("tolerates omitted fields from an older Control Plane during rollout", () => {
    expect(parsePanelRunCommitments({})).toEqual({ ok: true, value: {} });
  });

  it("rejects malformed commitment values", () => {
    expect(parsePanelRunCommitments({ analysisVersion: "" })).toEqual({ ok: false });
    expect(parsePanelRunCommitments({ targetNSource: "guessed" })).toEqual({ ok: false });
    expect(parsePanelRunCommitments({ plannedDurationDays: 0 })).toEqual({ ok: false });
    expect(parsePanelRunCommitments({ plannedDurationOverrideReason: "" })).toEqual({ ok: false });
  });
});
