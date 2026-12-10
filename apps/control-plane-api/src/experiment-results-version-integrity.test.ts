import {
  ANALYSIS_V1_VERSION,
  ANALYSIS_V2_VERSION,
  LEGACY_RUN_COMMITMENTS,
} from "@splitch/contracts";
import { parsePanelExperimentResultsOutput } from "@splitch/control-plane-sdk/panel-experiments";
import { describe, expect, it, vi } from "vitest";
import { binding, deps, RESULTS_PATH, stubRun } from "./delegated-routes-test-fixtures";
import { LATEST_RUN_ID, results } from "./panel-experiment-results-test-harness";
import { analysisEnvelope, statsOutput } from "./panel-experiments-test-fixtures";
import { makeTestApp as createApp } from "./test-app-fixture";

const v2Commitments = {
  analysis_version_source: "frozen" as const,
  analysis_version: ANALYSIS_V2_VERSION,
  target_n: 5000,
  target_n_source: "default" as const,
  planned_duration_days: 7,
  planned_duration_override_reason: null,
};

const v1Commitments = {
  ...v2Commitments,
  analysis_version: ANALYSIS_V1_VERSION,
};

const v2Stats = statsOutput({
  srm: {
    ...statsOutput().srm,
    srm_sequential_threshold_crossed: false,
    activated_srm_sequential_threshold_crossed: null,
  },
});

describe("experiment results D1-vs-Tinybird analysis_version integrity", () => {
  it("fails loud when Analysis reports a different analysis_version than D1 froze", async () => {
    const analysis = binding(
      [],
      Response.json({
        ...analysisEnvelope("run_7", statsOutput()),
        run_commitments: v1Commitments,
      }),
    );
    const response = await createApp(
      deps({
        bindings: { "analysis-api": analysis },
        experiments: {
          getRun: vi.fn(async () => ({
            ...stubRun("run_7", 7),
            analysisVersion: ANALYSIS_V2_VERSION,
          })),
        },
      }),
    ).request(RESULTS_PATH, { headers: { authorization: "Bearer stub" } });

    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
  });

  it("fails loud when D1 says legacy (null) but Analysis reports a frozen version", async () => {
    const analysis = binding(
      [],
      Response.json({
        ...analysisEnvelope("run_7", statsOutput()),
        run_commitments: v2Commitments,
      }),
    );
    const response = await createApp(
      deps({
        bindings: { "analysis-api": analysis },
        experiments: {
          getRun: vi.fn(async () => ({
            ...stubRun("run_7", 7),
            analysisVersion: null,
          })),
        },
      }),
    ).request(RESULTS_PATH, { headers: { authorization: "Bearer stub" } });

    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
  });

  it("passes through matching legacy and frozen commitments on public and panel Results", async () => {
    const legacyAnalysis = binding(
      [],
      Response.json({
        ...analysisEnvelope("run_7", statsOutput()),
        run_commitments: LEGACY_RUN_COMMITMENTS,
      }),
    );
    const legacyResponse = await createApp(
      deps({
        bindings: { "analysis-api": legacyAnalysis },
        experiments: {
          getRun: vi.fn(async () => ({
            ...stubRun("run_7", 7),
            analysisVersion: null,
          })),
        },
      }),
    ).request(RESULTS_PATH, { headers: { authorization: "Bearer stub" } });

    expect(legacyResponse.status).toBe(200);
    expect(await legacyResponse.json()).toMatchObject({
      state: "ready",
      run_commitments: LEGACY_RUN_COMMITMENTS,
    });

    const v2Analysis = binding(
      [],
      Response.json({
        ...analysisEnvelope("run_7", v2Stats),
        run_commitments: v2Commitments,
      }),
    );
    const v2Response = await createApp(
      deps({
        bindings: { "analysis-api": v2Analysis },
        experiments: {
          getRun: vi.fn(async () => ({
            ...stubRun("run_7", 7),
            analysisVersion: ANALYSIS_V2_VERSION,
          })),
        },
      }),
    ).request(RESULTS_PATH, { headers: { authorization: "Bearer stub" } });

    expect(v2Response.status).toBe(200);
    expect(await v2Response.json()).toMatchObject({
      state: "ready",
      run_commitments: v2Commitments,
    });

    const panelResponse = await results(
      vi.fn(async () =>
        Response.json({
          ...analysisEnvelope(LATEST_RUN_ID, statsOutput()),
          run_commitments: LEGACY_RUN_COMMITMENTS,
        }),
      ),
    );
    const parsed = parsePanelExperimentResultsOutput(await panelResponse.json());
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.state === "ready" && parsed.data.runCommitments).toEqual(
      LEGACY_RUN_COMMITMENTS,
    );
  });
});
