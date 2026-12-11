import { ANALYSIS_V2_VERSION, LEGACY_RUN_COMMITMENTS } from "@splitch/contracts";
import { cleanScenario } from "@splitch/contracts/testing";
import type { PanelExperimentRun } from "@splitch/control-plane-sdk/panel-experiments";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  metricsFixture,
  resultsFixture,
  resultsNoDataFixture,
} from "./experiment-results-test-fixtures";

const resultsData = vi.hoisted(() => ({
  current: null as unknown,
}));

vi.mock("#lib/experiments/experiments-query", () => ({
  experimentResultsQuery: () => ({}),
}));

vi.mock("@tanstack/react-query", () => ({
  useSuspenseQuery: () => {
    if (resultsData.current == null) {
      throw new Error("resultsData.current must be set before render");
    }
    return { data: resultsData.current };
  },
}));

const { ExperimentResultsPanel } = await import("#components/experiments/experiment-results-panel");

/**
 * Route-facing Results seam (SPL-302): early-Run `no_data` must render the
 * waiting state through ExperimentResultsPanel. The route errorComponent is
 * only for failed reads; healthy collecting must never look like an outage.
 * An ended Run must not be told the data plane is still catching up.
 */
describe("Experiment Results route no_data waiting state", () => {
  it("renders waiting-for-data for a running Run with no_data instead of the error page copy", () => {
    resultsData.current = resultsNoDataFixture({ missing: "metric_events", runStatus: "running" });

    const html = renderPanel();

    expect(html).toContain('data-testid="results-waiting"');
    expect(html).toContain("Run 2 · running");
    expect(html).toContain("Waiting for data");
    expect(html).toContain("Metric Events have not arrived yet");
    expect(html).not.toContain("Results unavailable");
    expect(html).not.toContain("collecting");
  });

  it("names Exposures when that is the missing input on a running Run", () => {
    resultsData.current = resultsNoDataFixture({ missing: "exposures", runStatus: "running" });

    expect(renderPanel()).toContain("Exposures have not arrived for this Run yet");
  });

  it("does not tell an ended Run that data is still arriving", () => {
    resultsData.current = resultsNoDataFixture({ missing: "metric_events", runStatus: "ended" });

    const html = renderPanel({
      ...runningRun(),
      status: "ended",
      endedAt: "2026-07-20T00:00:00.000Z",
    });

    expect(html).toContain('data-testid="results-waiting"');
    expect(html).toContain("Run 2 · ended");
    expect(html).toContain("No data for this Run");
    expect(html).toContain("Nothing further will arrive");
    expect(html).not.toContain("Waiting for data");
    expect(html).not.toContain("will appear here once");
    expect(html).not.toContain("Results unavailable");
  });

  it("surfaces frozen Run commitments on ready Results", () => {
    resultsData.current = {
      ...resultsFixture(cleanScenario()),
      runCommitments: {
        analysis_version_source: "frozen",
        analysis_version: ANALYSIS_V2_VERSION,
        target_n: 5000,
        target_n_source: "default",
        planned_duration_days: 10,
        planned_duration_override_reason: "holiday code freeze",
      },
    };

    const html = renderPanel();

    expect(html).toContain(ANALYSIS_V2_VERSION);
    expect(html).toContain("10 days planned (override: holiday code freeze)");
    expect(html).toContain("target n 5,000 (default)");
  });

  it("labels legacy Runs on ready Results without inventing commitments", () => {
    resultsData.current = {
      ...resultsFixture(cleanScenario()),
      runCommitments: LEGACY_RUN_COMMITMENTS,
    };

    const html = renderPanel();

    expect(html).toContain("legacy-unversioned · legacy");
    expect(html).toContain("no recorded sequential target or planned duration commitment");
  });

  it("separates exploratory Guardrail breaches from Start-locked regression advisories", () => {
    const scenario = cleanScenario();
    resultsData.current = resultsFixture(scenario, {
      stats: {
        ...scenario.stats,
        guardrail_results: [
          {
            metric_id: "checkout_latency_p95",
            variant: "treatment",
            threshold: -0.05,
            ci_lower: -0.18,
            is_breached: true,
            breach_reason: "threshold_crossed",
            in_bh_family: false,
            exploratory: true,
            decision_valid: false,
          },
        ],
      },
    });

    const html = renderPanel();

    expect(html).not.toContain('data-testid="ship-guardrail-advisory"');
    expect(html).not.toContain("would ship a known regression");
    expect(html).toContain('data-testid="exploratory-guardrail-advisory"');
    expect(html).toContain("Checkout latency p95");
    expect(html).toContain("do not alter the locked Ship Recommendation");
  });
});

function renderPanel(run: PanelExperimentRun = runningRun()): string {
  return renderToStaticMarkup(
    <ExperimentResultsPanel
      environments={[{ environmentId: "env_1", env: "dev" }]}
      flagId="flag_1"
      appId="app_1"
      environmentId="env_1"
      experimentId="exp_1"
      metrics={metricsFixture()}
      run={run}
    />,
  );
}

function runningRun(): PanelExperimentRun {
  return {
    id: "run_2",
    experimentId: "exp_1",
    environmentId: "env_1",
    runNumber: 2,
    status: "running",
    targetingKey: "userId",
    targetingKeyType: "user",
    activationMetricId: null,
    salt: "salt-2",
    allocation: { control: 50, treatment: 50 },
    controlVariantId: "variant_control",
    variantsJson: JSON.stringify([
      { id: "variant_control", name: "control", value: false },
      { id: "variant_treatment", name: "treatment", value: true },
    ]),
    targetingRulesJson: "[]",
    targetN: null,
    decisionFamilyJson: "[]",
    guardrailDecisionsJson: "[]",
    metricVarianceConfigJson: "[]",
    decisionMetricIds: [],
    decisionGuardrailMetricIds: [],
    confidenceLevel: 0.95,
    horizon: "sequential",
    sampleSizeLocked: null,
    configHash: "sha256:2",
    startedAt: "2026-07-19T00:00:00.000Z",
    endedAt: null,
    startReason: null,
    endReason: null,
    createdAt: "2026-07-19T00:00:00.000Z",
  };
}
