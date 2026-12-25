import { TableSkeleton } from "@splitch/ui/state/table-skeleton";
import { createFileRoute } from "@tanstack/react-router";
import { ExperimentResultsPanel } from "#components/experiments/experiment-results-panel";
import { SectionUnavailable } from "#components/shared/section-unavailable";
import { useExperimentDetailRouteData } from "#lib/experiments/experiment-detail-route";
import { reportRouteError } from "#lib/observability/panel-observability";

export const Route = createFileRoute(
  "/$orgSlug/$appSlug/$env/experiments/$experimentId/runs/$runId/results",
)({
  onCatch: (error) =>
    reportRouteError(
      "section",
      error,
      "/$orgSlug/$appSlug/$env/experiments/$experimentId/runs/$runId/results",
    ),
  errorComponent: ({ error }) => (
    <SectionUnavailable bare error={error} backTo="Experiments" title="Results unavailable" />
  ),
  // A Results read that fails must say so. Rendering nothing would read as an
  // Experiment with no numbers rather than as a read that did not complete.
  // The Experiment detail layout above owns the body inset, so these render bare.
  pendingComponent: TableSkeleton,
  component: PinnedRunResultsTab,
});

function PinnedRunResultsTab() {
  const route = useExperimentDetailRouteData();
  const run = route.data.runs.find((item) => item.id === route.selectedRunId);
  if (!run) throw new Error("Experiment Run not found");
  return (
    <ExperimentResultsPanel
      environments={route.environments}
      flagId={route.data.experiment.flagId}
      appId={route.scope.appId}
      environmentId={route.scope.environmentId}
      experimentId={route.data.experiment.id}
      metrics={route.data.metrics}
      run={run}
    />
  );
}
