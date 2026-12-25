import type { OverviewExperiments, RunAttentionUnavailableReason } from "@splitch/contracts";
import { WidgetErrorState } from "@splitch/ui/state/widget-error-state";
import { type RouterState, useRouter, useRouterState } from "@tanstack/react-router";
import { experimentsUnavailableCopy } from "#lib/overview/overview-view";
import { useHydrated } from "#lib/shared/use-hydrated";

const reasonLabels: Record<RunAttentionUnavailableReason, string> = {
  missing: "Waiting for the first summary",
  stale: "Summary is being refreshed",
  unsupported_analysis_version: "Unsupported Analysis version",
  invalid_analysis_inputs: "Invalid Analysis inputs",
  analysis_provenance: "Analysis could not verify the source data",
  outcome_history_expired: "Outcome history has expired",
  analysis_unavailable: "Analysis is unavailable",
};

/**
 * The degraded rendering for unavailable Experiment attention on Overview.
 *
 * It never renders as "all clear", and it only offers a retry when the Worker
 * said one could help; otherwise the copy says plainly that refreshing will not
 * fix it.
 */
export function OverviewUnavailable({
  experiments,
  onRetry,
  scopeHref,
}: {
  experiments: OverviewExperiments;
  onRetry: () => void;
  scopeHref: string;
}) {
  const router = useRouter();
  const retryPending = useRouterState({ select: isOverviewReadPending });
  const hydrated = useHydrated();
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
                  aria-disabled={hydrated && retryPending ? true : undefined}
                  className="rounded-md border border-border px-3 py-1.5 font-medium text-sm hover:bg-accent aria-disabled:opacity-50"
                  onClick={() => {
                    if (!isOverviewReadPending(router.state)) onRetry();
                  }}
                  type="button"
                >
                  Retry
                </button>
              ),
            }
          : {})}
      />
      {copy.retryable ? (
        <p className="mt-2 text-center text-muted-foreground text-sm">
          This page retries automatically for about a minute.
        </p>
      ) : null}
      {experiments.status === "ok" && experiments.unavailableRuns ? (
        <ul className="mt-3 grid gap-2">
          {experiments.unavailableRuns.map((experiment) => (
            <li key={experiment.runId}>
              <a
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border px-3 py-2 text-sm hover:bg-accent"
                href={`${scopeHref}/experiments/${encodeURIComponent(experiment.id)}/results`}
              >
                <span className="min-w-0 wrap-anywhere font-medium text-foreground">
                  {experiment.name}
                </span>
                <span className="text-muted-foreground">{reasonLabels[experiment.reason]}</span>
              </a>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function isOverviewReadPending(state: RouterState) {
  // The active route can keep showing its previous data during a loader refresh.
  return state.isLoading || state.matches.at(-1)?.isFetching === "loader";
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
