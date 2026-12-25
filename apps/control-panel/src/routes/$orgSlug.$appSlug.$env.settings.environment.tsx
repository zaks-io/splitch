import { PanelSkeleton } from "@splitch/ui/state/panel-skeleton";
import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, getRouteApi } from "@tanstack/react-router";
import { EnvironmentSettings } from "#components/environments/environment-settings";
import { SectionUnavailable } from "#components/shared/section-unavailable";
import { reportRouteError } from "#lib/observability/panel-observability";
import { environmentSettingsQuery } from "#lib/settings/settings-query";

const appScopeRoute = getRouteApi("/$orgSlug/$appSlug/$env");

export const Route = createFileRoute("/$orgSlug/$appSlug/$env/settings/environment")({
  onCatch: (error) =>
    reportRouteError("section", error, "/$orgSlug/$appSlug/$env/settings/environment"),
  onError: (error: unknown) => {
    reportRouteError("section", error, "/$orgSlug/$appSlug/$env/settings/environment");
  },
  // The settings layout above owns the body inset, so these render bare.
  errorComponent: ({ error }) => (
    <SectionUnavailable error={error} backTo="Settings" bare title="Settings unavailable" />
  ),
  pendingComponent: PanelSkeleton,
  component: EnvironmentSettingsRoute,
});

function EnvironmentSettingsRoute() {
  const { scope } = appScopeRoute.useLoaderData();
  const { data } = useSuspenseQuery(
    environmentSettingsQuery({
      appId: scope.appId,
      environmentId: scope.environmentId,
    }),
  );
  return <EnvironmentSettings settings={data} />;
}
