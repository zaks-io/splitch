import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  applyMeasurementSaveOutcome,
  buildMeasurementPatch,
  type MeasurementSyncState,
  saveMeasurementUpdate,
  selectMeasurementPatch,
} from "./experiment-measurement-patch";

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

  it("keeps the diff baseline aligned with the local draft and retains snapshot retry across rejected retries", async () => {
    let sync: MeasurementSyncState = {
      baseline: { conversionWindowMs: 86_400_000, secondary: [], guardrails: [] },
      pendingSnapshotPatch: null,
    };
    // Another client changes conversionWindowMs to 48h and refreshes props without remounting.
    // Because the diff compares against state-held baseline (24h), adding a secondary Metric
    // emits ONLY metrics and never overwrites conversionWindowMs.
    const draft = { conversionHours: 24, secondary: ["m_sec"], guardrails: [] };
    const firstPatch = selectMeasurementPatch(
      buildMeasurementPatch({
        initial: sync.baseline,
        current: draft,
        decisionMetrics: ["m_goal"],
        decisionGuardrails: [],
      }),
      sync.pendingSnapshotPatch,
    );
    expect(firstPatch).toEqual({
      metrics: [{ metricId: "m_goal" }, { metricId: "m_sec" }],
    });
    if (!firstPatch) throw new Error("expected patch");

    // First save updates D1 but Tinybird snapshot delivery fails.
    const failedSnapshot = await saveMeasurementUpdate(
      async () => ({ ok: true, data: { runSnapshotShipped: false } }),
      async () => undefined,
      () => undefined,
      (committed) => {
        sync = applyMeasurementSaveOutcome(sync, draft, firstPatch, committed);
      },
    );
    expect(failedSnapshot).toBe("snapshot_failed");
    expect(sync.baseline.secondary).toEqual(["m_sec"]);
    expect(sync.pendingSnapshotPatch).toEqual(firstPatch);

    // Next attempt (unchanged draft) selects the pending diff-only patch, and if that retry
    // errors, pendingSnapshotPatch stays set so the user can retry again.
    const changedAfterSave = buildMeasurementPatch({
      initial: sync.baseline,
      current: draft,
      decisionMetrics: ["m_goal"],
      decisionGuardrails: [],
    });
    expect(changedAfterSave).toEqual({});
    const retryPatch = selectMeasurementPatch(changedAfterSave, sync.pendingSnapshotPatch);
    expect(retryPatch).toEqual(firstPatch);
    if (!retryPatch) throw new Error("expected retry patch");

    const erroredRetry = await saveMeasurementUpdate(
      async () => ({ ok: false }),
      async () => undefined,
      () => undefined,
      (committed) => {
        sync = applyMeasurementSaveOutcome(sync, draft, retryPatch, committed);
      },
    );
    expect(erroredRetry).toBe("error");
    expect(selectMeasurementPatch(changedAfterSave, sync.pendingSnapshotPatch)).toEqual(firstPatch);

    // Once snapshot delivery finally succeeds, retry eligibility clears.
    const delivered = await saveMeasurementUpdate(
      async () => ({ ok: true, data: { runSnapshotShipped: true } }),
      async () => undefined,
      () => undefined,
      (committed) => {
        sync = applyMeasurementSaveOutcome(sync, draft, retryPatch, committed);
      },
    );
    expect(delivered).toBe("saved");
    expect(selectMeasurementPatch(changedAfterSave, sync.pendingSnapshotPatch)).toBeNull();
  });
});
