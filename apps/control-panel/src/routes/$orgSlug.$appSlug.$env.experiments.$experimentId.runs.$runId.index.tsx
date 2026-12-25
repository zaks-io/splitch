import { createFileRoute } from "@tanstack/react-router";
import { ExperimentTabStub } from "#components/experiments/experiment-detail";
import { ExperimentResultsPanel } from "#components/experiments/experiment-results-panel";
import { SectionUnavailable } from "#components/shared/section-unavailable";
import { useExperimentDetailRouteData } from "#lib/experiments/experiment-detail-route";
import { reportRouteError } from "#lib/observability/panel-observability";

export const Route = createFileRoute(
  "/$orgSlug/$appSlug/$env/experiments/$experimentId/runs/$runId/",
)({
  onCatch: (error) =>
    reportRouteError(
      "section",
      error,
      "/$orgSlug/$appSlug/$env/experiments/$experimentId/runs/$runId/",
    ),
  errorComponent: ({ error }) => (
    <SectionUnavailable bare error={error} backTo="Experiments" title="Results unavailable" />
  ),
  component: AdaptivePinnedRunTab,
});

function AdaptivePinnedRunTab() {
  const route = useExperimentDetailRouteData();
  const run = route.data.runs.find((item) => item.id === route.selectedRunId);
  // An unknown Run id must not read as "this Experiment has no Run yet".
  if (!run) throw new Error("Experiment Run not found");
  if (route.activeTab !== "results") {
    return <ExperimentTabStub run={run} tab={route.activeTab} />;
  }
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
