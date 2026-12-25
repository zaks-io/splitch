import { TableSkeleton } from "@splitch/ui/state/table-skeleton";
import { createFileRoute } from "@tanstack/react-router";
import { ExperimentResultsPanel } from "#components/experiments/experiment-results-panel";
import { SectionUnavailable } from "#components/shared/section-unavailable";
import { useExperimentDetailRouteData } from "#lib/experiments/experiment-detail-route";
import { reportRouteError } from "#lib/observability/panel-observability";

export const Route = createFileRoute("/$orgSlug/$appSlug/$env/experiments/$experimentId/results")({
  onCatch: (error) =>
    reportRouteError("section", error, "/$orgSlug/$appSlug/$env/experiments/$experimentId/results"),
  errorComponent: ({ error }) => (
    <SectionUnavailable bare error={error} backTo="Experiments" title="Results unavailable" />
  ),
  // A Results read that fails must say so. Rendering nothing would read as an
  // Experiment with no numbers rather than as a read that did not complete.
  // The Experiment detail layout above owns the body inset, so these render bare.
  pendingComponent: TableSkeleton,
  component: ExperimentResultsTab,
});

function ExperimentResultsTab() {
  const route = useExperimentDetailRouteData();
  return (
    <ExperimentResultsPanel
      environments={route.environments}
      flagId={route.data.experiment.flagId}
      appId={route.scope.appId}
      environmentId={route.scope.environmentId}
      experimentId={route.data.experiment.id}
      metrics={route.data.metrics}
      run={route.data.runs[0]}
    />
  );
}
