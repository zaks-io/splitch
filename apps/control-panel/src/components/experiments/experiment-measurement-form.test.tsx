import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("#lib/experiments/control-plane-experiment-functions", () => ({
  updateControlPanelExperiment: vi.fn(),
}));
vi.mock("#lib/experiments/use-experiment-detail-refresh", () => ({
  useExperimentDetailRefresh: () => vi.fn(),
}));

const { MeasurementStatusAlert, saveMeasurementUpdate } = await import(
  "#components/experiments/experiment-measurement-form"
);

describe("ExperimentMeasurementForm save & refresh error handling", () => {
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
