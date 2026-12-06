import type { OverviewExperiments } from "@splitch/contracts";
import { WidgetErrorState } from "@splitch/ui/state/widget-error-state";
import { experimentsUnavailableCopy } from "#lib/overview/overview-view";

/**
 * The degraded rendering for an Experiment card whose Analysis read failed.
 *
 * It never renders as "all clear", and it only offers a retry when the Worker
 * said one could help; otherwise the copy says plainly that refreshing will not
 * fix it.
 */
export function OverviewUnavailable({
  experiments,
  onRetry,
}: {
  experiments: OverviewExperiments;
  onRetry: () => void;
}) {
  const copy = unavailableCopy(experiments);
  if (!copy) return null;
  const reason = experiments.status === "ok" ? "partial" : experiments.reason;
  return (
    <div data-overview-state="unavailable" data-overview-reason={reason}>
      <WidgetErrorState
        className="border-none bg-transparent p-0"
        description={copy.description}
        title={copy.title}
        {...(copy.retryable
          ? {
              action: (
                <button
                  className="rounded-md border border-border px-3 py-1.5 font-medium text-sm hover:bg-accent"
                  onClick={onRetry}
                  type="button"
                >
                  Retry
                </button>
              ),
            }
          : {})}
      />
    </div>
  );
}

function unavailableCopy(experiments: OverviewExperiments) {
  if (experiments.status === "unavailable") return experimentsUnavailableCopy(experiments);
  const runs = experiments.unavailableRuns;
  if (!runs) return null;
  const count = runs.length;
  return {
    title: "Some Experiment results are unavailable",
    description: `Attention is unknown for ${count} ${count === 1 ? "Run" : "Runs"}.`,
    retryable: runs.some((run) => run.retryable),
  };
}
