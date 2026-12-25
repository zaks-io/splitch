import { PanelSkeleton } from "@splitch/ui/state/panel-skeleton";
import { createFileRoute } from "@tanstack/react-router";
import { OverviewPage } from "#components/overview/overview-page";
import { SectionUnavailable } from "#components/shared/section-unavailable";
import { PanelPageBody } from "#components/shell/panel-page-body";
import { useRetryableRefresh } from "#lib/live-updates/use-retryable-refresh";
import { reportRouteError } from "#lib/observability/panel-observability";
import { loadControlPanelOverview } from "#lib/overview/control-plane-overview-functions";
import { activeEnvironment, SectionLoaderError } from "#lib/shared/loader-context";
import { scopedHref } from "#lib/shell/app-shell-navigation";
import { documentTitle } from "#lib/shell/document-title";

export const Route = createFileRoute("/$orgSlug/$appSlug/$env/")({
  loader: async ({ context }) => {
    const scoped = context.scoped;
    const result = await loadControlPanelOverview({
      data: {
        appId: scoped.scope.appId,
        environmentId: scoped.scope.environmentId,
      },
    });
    if (!result.ok) throw new SectionLoaderError(result);
    const environment = activeEnvironment(scoped);
    return {
      overview: result.data,
      scope: scoped.scope,
      guarded: environment.guarded,
      temporary: environment.temporary !== null,
    };
  },
  head: ({ params }) => ({
    meta: [{ title: documentTitle("Overview", params.appSlug, params.env) }],
  }),
  onError: (error: unknown) => {
    reportRouteError("section", error, "/$orgSlug/$appSlug/$env/");
  },
  errorComponent: ({ error }) => (
    <SectionUnavailable error={error} backTo="App" title="Overview unavailable" />
  ),
  pendingComponent: () => (
    <PanelPageBody>
      <PanelSkeleton />
    </PanelPageBody>
  ),
  component: OverviewSectionRoute,
});

function OverviewSectionRoute() {
  const { guarded, overview, scope, temporary } = Route.useLoaderData();
  const scopeHref = scopedHref(scope);
  const experiments = overview.experiments;
  const retry = useRetryableRefresh(
    scopeHref,
    experiments.status === "unavailable"
      ? experiments.retryable
      : Boolean(experiments.unavailableRuns?.some((run) => run.retryable)),
  );

  return (
    <PanelPageBody>
      <OverviewPage
        env={scope.env}
        guarded={guarded}
        onRetry={retry}
        overview={overview}
        scopeHref={scopeHref}
        temporary={temporary}
      />
    </PanelPageBody>
  );
}
