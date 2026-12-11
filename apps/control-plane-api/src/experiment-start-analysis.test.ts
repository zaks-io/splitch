import type { Repository } from "@splitch/db";
import { describe, expect, it } from "vitest";
import { frozenAnalysisConfig } from "./experiment-start-analysis";

describe("frozenAnalysisConfig", () => {
  it("rejects a Control-only allocation carrying decision Metrics as a validation error", async () => {
    const repo = {
      experiments: {
        listMetricsByIds: async (_scope: unknown, ids: string[]) =>
          ids.map((id) => ({
            id,
            kind: "binomial",
            eventDefinitionId: "evt_def_1",
            downsideThresholdPct: null,
          })),
      },
    } as unknown as Repository;

    const result = await frozenAnalysisConfig(
      repo,
      "app_1",
      { metrics: [{ metricId: "metric_1" }], guardrailMetrics: [] },
      [],
      60_000,
      "user",
      "req_control_only",
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.response.status).toBe(400);
    const body = (await result.response.json()) as {
      code: string;
      details: { issues: Array<{ path: string[]; message: string }> };
    };
    expect(body.code).toBe("VALIDATION_ERROR");
    expect(body.details.issues[0]?.path).toEqual(["body", "allocation"]);
    expect(body.details.issues[0]?.message).toContain("decision Metrics");
  });
});
