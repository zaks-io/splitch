import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { buildMeasurementPatch, saveMeasurementUpdate } from "./experiment-measurement-patch";

vi.mock("#lib/experiments/control-plane-experiment-functions", () => ({
  updateControlPanelExperiment: vi.fn(),
}));
vi.mock("#lib/experiments/use-experiment-detail-refresh", () => ({
  useExperimentDetailRefresh: () => vi.fn(),
}));

const { MeasurementStatusAlert } = await import(
  "#components/experiments/experiment-measurement-form"
);

describe("ExperimentMeasurementForm save, diff-only patch, and refresh handling", () => {
  it("emits only changed measurement fields so independent tabs do not overwrite each other", () => {
    const windowOnly = buildMeasurementPatch({
      initial: { conversionWindowMs: 86_400_000, secondary: ["m_sec"], guardrails: [] },
      current: { conversionHours: 48, secondary: ["m_sec"], guardrails: [] },
      decisionMetrics: ["m_goal"],
      decisionGuardrails: ["m_guard"],
    });
    expect(windowOnly).toEqual({ conversionWindowMs: 172_800_000 });

    const secondaryOnly = buildMeasurementPatch({
      initial: { conversionWindowMs: 86_400_000, secondary: [], guardrails: [] },
      current: { conversionHours: 24, secondary: ["m_sec"], guardrails: [] },
      decisionMetrics: ["m_goal"],
      decisionGuardrails: ["m_guard"],
    });
    expect(secondaryOnly).toEqual({
      metrics: [{ metricId: "m_goal" }, { metricId: "m_sec" }],
    });

    const unchanged = buildMeasurementPatch({
      initial: { conversionWindowMs: 86_400_000, secondary: ["m_sec"], guardrails: [] },
      current: { conversionHours: 24, secondary: ["m_sec"], guardrails: [] },
      decisionMetrics: ["m_goal"],
      decisionGuardrails: [],
    });
    expect(unchanged).toEqual({});
  });

  it("preserves the confirmed snapshot_failed warning even when post-save refresh throws", async () => {
    const states: string[] = [];
    const finalState = await saveMeasurementUpdate(
      async () => ({ ok: true, data: { runSnapshotShipped: false } }),
      async () => {
        throw new Error("transient refetch failure");
      },
      (state) => states.push(state),
    );

    expect(finalState).toBe("snapshot_failed");
    expect(states).toEqual(["saving", "snapshot_failed"]);

    const html = renderToStaticMarkup(<MeasurementStatusAlert state={finalState} />);
    expect(html).toContain("Measurement saved, but recompute snapshot failed");
    expect(html).not.toContain("Measurement not saved");
  });

  it("reports saved_refresh_failed instead of 'Measurement not saved' when D1 saved but refresh threw", async () => {
    const states: string[] = [];
    const finalState = await saveMeasurementUpdate(
      async () => ({ ok: true, data: { runSnapshotShipped: true } }),
      async () => {
        throw new Error("transient refetch failure");
      },
      (state) => states.push(state),
    );

    expect(finalState).toBe("saved_refresh_failed");
    expect(states).toEqual(["saving", "saved", "saved_refresh_failed"]);

    const html = renderToStaticMarkup(<MeasurementStatusAlert state={finalState} />);
    expect(html).toContain("Measurement saved");
    expect(html).toContain("refreshing this view failed");
    expect(html).not.toContain("Measurement not saved");
  });
});
