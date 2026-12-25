import { createFileRoute } from "@tanstack/react-router";
import { ExperimentTabStub } from "#components/experiments/experiment-detail";
import { ExperimentResultsPanel } from "#components/experiments/experiment-results-panel";
import { SectionUnavailable } from "#components/shared/section-unavailable";
import { useExperimentDetailRouteData } from "#lib/experiments/experiment-detail-route";
import { reportRouteError } from "#lib/observability/panel-observability";

export const Route = createFileRoute("/$orgSlug/$appSlug/$env/experiments/$experimentId/")({
  onCatch: (error) =>
    reportRouteError("section", error, "/$orgSlug/$appSlug/$env/experiments/$experimentId/"),
  errorComponent: ({ error }) => (
    <SectionUnavailable bare error={error} backTo="Experiments" title="Results unavailable" />
  ),
  component: AdaptiveExperimentTab,
});

function AdaptiveExperimentTab() {
  const route = useExperimentDetailRouteData();
  if (route.activeTab !== "results") {
    return <ExperimentTabStub run={route.data.runs[0]} tab={route.activeTab} />;
  }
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
