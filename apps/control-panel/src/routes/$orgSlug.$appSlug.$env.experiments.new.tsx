import { createFileRoute } from "@tanstack/react-router";
import { ExperimentCreateForm } from "#components/experiments/experiment-create-form";
import { SectionPending } from "#components/shared/section-pending";
import { SectionUnavailable } from "#components/shared/section-unavailable";
import { PanelPageBody } from "#components/shell/panel-page-body";
import { loadControlPanelFlags } from "#lib/flags/control-plane-flag-functions";
import { reportRouteError } from "#lib/observability/panel-observability";
import { activeEnvironment, SectionLoaderError } from "#lib/shared/loader-context";
import { scopedHref } from "#lib/shell/app-shell-navigation";
import { documentTitle } from "#lib/shell/document-title";

export const Route = createFileRoute("/$orgSlug/$appSlug/$env/experiments/new")({
  loader: async ({ context }) => {
    const scoped = context.scoped;
    if (activeEnvironment(scoped).temporary) return { flags: [], scope: scoped.scope };
    // An Experiment controls exactly one Flag, so the Flag catalog is what step 1
    // is choosing from. Reusing the Flags page read keeps one source for it.
    const flags = await loadControlPanelFlags({ data: scoped.scope });
    if (!flags.ok) throw new SectionLoaderError(flags);
    return {
      flags: flags.data.items.map((item) => item.definition),
      scope: scoped.scope,
    };
  },
  head: ({ params }) => ({
    meta: [{ title: documentTitle("New Experiment", params.appSlug, params.env) }],
  }),
  onError: (error: unknown) => {
    reportRouteError("section", error, "/$orgSlug/$appSlug/$env/experiments/new");
  },
  errorComponent: ({ error }) => (
    <SectionUnavailable
      error={error}
      backTo="Experiments"
      title="Experiment creation unavailable"
    />
  ),
  pendingComponent: SectionPending,
  component: NewExperimentRoute,
});

function NewExperimentRoute() {
  const { flags, scope } = Route.useLoaderData();
  return (
    <PanelPageBody>
      <div className="mx-auto w-full max-w-2xl">
        <ExperimentCreateForm flags={flags} scope={scope} scopeHref={scopedHref(scope)} />
      </div>
    </PanelPageBody>
  );
}
