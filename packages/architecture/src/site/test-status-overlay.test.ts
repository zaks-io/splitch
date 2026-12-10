import { describe, expect, it } from "vitest";
import type { NodeHealth } from "../test-status-types";
import { badgeForHealth } from "./test-status-overlay";

function sampleHealth(overrides: Partial<NodeHealth>): NodeHealth {
  return {
    fqn: "splitch.evaluation-api.evaluate",
    title: "Evaluate",
    kind: "component",
    status: "passing",
    staleReasons: [],
    unitTests: ["apps/evaluation-api/src/evaluate.test.ts"],
    integrationTests: [],
    pipeTests: [],
    counts: {
      filesTotal: 1,
      filesRecorded: 1,
      filesPassing: 1,
      filesFailing: 0,
      filesStale: 0,
      testsPassed: 14,
      testsFailed: 0,
      testsSkipped: 0,
    },
    failingCases: [],
    lastRunAt: "2026-12-10T20:00:00Z",
    verifyCommands: [],
    upstreamDependents: [],
    downstreamDependencies: [],
    ...overrides,
  };
}

describe("badgeForHealth", () => {
  it("formats passing, failing, stale, and untested pills with actionable tooltips", () => {
    const pass = badgeForHealth(sampleHealth({}));
    expect(pass.status).toBe("passing");
    expect(pass.label).toBe("✓ 14");
    expect(pass.title).toContain("14 passed across 1 file");

    const fail = badgeForHealth(
      sampleHealth({
        status: "failing",
        counts: {
          filesTotal: 1,
          filesRecorded: 1,
          filesPassing: 0,
          filesFailing: 1,
          filesStale: 0,
          testsPassed: 12,
          testsFailed: 2,
          testsSkipped: 0,
        },
        failingCases: [
          {
            file: "apps/evaluation-api/src/evaluate.test.ts",
            name: "handles flag off",
            message: "expected false",
          },
        ],
      }),
    );
    expect(fail.label).toBe("✕ 2");
    expect(fail.title).toContain("handles flag off");

    const stale = badgeForHealth(
      sampleHealth({
        status: "stale",
        staleReasons: ["apps/evaluation-api/src/evaluate.ts modified since last test run"],
        counts: {
          filesTotal: 1,
          filesRecorded: 1,
          filesPassing: 0,
          filesFailing: 0,
          filesStale: 1,
          testsPassed: 14,
          testsFailed: 0,
          testsSkipped: 0,
        },
      }),
    );
    expect(stale.label).toBe("↻ stale");
    expect(stale.title).toContain("evaluate.ts modified");

    const untested = badgeForHealth(
      sampleHealth({
        status: "untested",
        unitTests: [],
        counts: {
          filesTotal: 0,
          filesRecorded: 0,
          filesPassing: 0,
          filesFailing: 0,
          filesStale: 0,
          testsPassed: 0,
          testsFailed: 0,
          testsSkipped: 0,
        },
      }),
    );
    expect(untested.label).toBe("○ 0");
    expect(untested.title).toContain("no mapped unit or integration tests");
  });
});
