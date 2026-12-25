import { NotFoundPage } from "@splitch/ui/state/not-found-page";
import { createFileRoute, notFound } from "@tanstack/react-router";
import { PromotionPage } from "#components/promotions/promotion-page";
import { SectionPending } from "#components/shared/section-pending";
import { SectionBackLink, SectionUnavailable } from "#components/shared/section-unavailable";
import { PanelPageBody } from "#components/shell/panel-page-body";
import { loadControlPanelFlagDetail } from "#lib/flags/control-plane-flag-functions";
import { isFlagDetailNotFound } from "#lib/flags/flag-detail-data";
import type { FlagDetailView } from "#lib/flags/flag-detail-view";
import { reportRouteError } from "#lib/observability/panel-observability";
import {
  type PromotionSourceOption,
  promotionSources,
  resolvePromotionSource,
} from "#lib/promotions/promotion-source";
import { SectionLoaderError } from "#lib/shared/loader-context";
import { scopedHref } from "#lib/shell/app-shell-navigation";
import { documentTitle } from "#lib/shell/document-title";

type PromotionLoaded = {
  kind: "ready";
  source: FlagDetailView;
  target: FlagDetailView;
  sourceEnvironmentId: string;
  sourceOptions: readonly PromotionSourceOption[];
  appId: string;
  environmentId: string;
  scopeHref: string;
};

type PromotionBlocked = {
  kind: "no-sources" | "unknown-source" | "unconfigured-source" | "unconfigured-target";
  env: string;
  requested?: string;
  scopeHref: string;
  flagKey: string;
};

async function readFlagDetail(
  appId: string,
  env: string,
  environmentId: string,
  flagKey: string,
): Promise<FlagDetailView> {
  const result = await loadControlPanelFlagDetail({ data: { appId, env, environmentId, flagKey } });
  if (!result.ok) throw new SectionLoaderError(result);
  if (isFlagDetailNotFound(result.data)) throw notFound();
  return result.data;
}

export const Route = createFileRoute("/$orgSlug/$appSlug/$env/flags/$flagKey_/promote")({
  validateSearch: (search: Record<string, unknown>) => ({
    from: typeof search.from === "string" && search.from.length > 0 ? search.from : undefined,
  }),
  loaderDeps: ({ search }) => ({ from: search.from }),
  loader: async ({ context, deps, params }): Promise<PromotionLoaded | PromotionBlocked> => {
    const scoped = context.scoped;
    const scope = scoped.scope;
    const base = { scopeHref: scopedHref(scope), flagKey: params.flagKey, env: scope.env };
    const sources = promotionSources(scoped.navigation, scope.appId, scope.env);
    if (sources.length === 0) return { kind: "no-sources", ...base };

    const source = resolvePromotionSource(sources, deps.from);
    if (!source) return { kind: "unknown-source", requested: deps.from, ...base };

    const [target, sourceDetail] = await Promise.all([
      readFlagDetail(scope.appId, scope.env, scope.environmentId, params.flagKey),
      readFlagDetail(scope.appId, source.env, source.environmentId, params.flagKey),
    ]);

    // A Promotion writes the target's Configuration and reads the source's. The
    // Worker answers a missing one with FLAG_NOT_FOUND, so saying which side is
    // missing here is the difference between an actionable screen and a 404.
    if (!sourceDetail.configured) {
      return { kind: "unconfigured-source", requested: source.env, ...base };
    }
    if (!target.configured) return { kind: "unconfigured-target", ...base };

    return {
      kind: "ready",
      source: sourceDetail,
      target,
      sourceEnvironmentId: source.environmentId,
      sourceOptions: sources,
      appId: scope.appId,
      environmentId: scope.environmentId,
      scopeHref: base.scopeHref,
    };
  },
  head: ({ loaderData, params }) => ({
    meta: [
      {
        title: documentTitle(
          `Promote ${
            loaderData?.kind === "ready"
              ? loaderData.target.name
              : (loaderData?.flagKey ?? params.flagKey)
          }`,
          params.appSlug,
          params.env,
        ),
      },
    ],
  }),
  onError: (error: unknown) => {
    reportRouteError("section", error, "/$orgSlug/$appSlug/$env/flags/$flagKey/promote");
  },
  errorComponent: ({ error }) => (
    <SectionUnavailable error={error} backTo="Flags" title="Promotion unavailable" />
  ),
  pendingComponent: SectionPending,
  component: PromotionRoute,
});

function PromotionRoute() {
  const loaded = Route.useLoaderData();

  if (loaded.kind !== "ready") {
    return (
      <PanelPageBody>
        <PromotionBlockedPage blocked={loaded} />
      </PanelPageBody>
    );
  }

  return (
    <PanelPageBody>
      <PromotionPage
        appId={loaded.appId}
        scopeHref={loaded.scopeHref}
        source={loaded.source}
        sourceEnvironmentId={loaded.sourceEnvironmentId}
        sourceOptions={loaded.sourceOptions}
        target={loaded.target}
        targetEnvironmentId={loaded.environmentId}
      />
    </PanelPageBody>
  );
}

function PromotionBlockedPage({ blocked }: { blocked: PromotionBlocked }) {
  if (blocked.kind === "unknown-source") {
    return (
      <NotFoundPage
        action={<SectionBackLink to="Flags" />}
        description={`No Environment named "${blocked.requested}" is available in this App, so there is nothing to promote from.`}
        title="Unknown source Environment"
      />
    );
  }
  if (blocked.kind === "no-sources") {
    return (
      <NotFoundPage
        action={<SectionBackLink to="Flags" />}
        description={`${blocked.env} is the only Environment in this App. Promotion moves a Flag Configuration between two of them.`}
        title="Nothing to promote from"
      />
    );
  }
  return (
    <NotFoundPage
      action={<SectionBackLink to="Flags" />}
      description={
        blocked.kind === "unconfigured-source"
          ? `This Flag has no Configuration in ${blocked.requested}, so there is no Configuration to promote.`
          : `This Flag has no Configuration in ${blocked.env} yet, so there is nothing here for a Promotion to change.`
      }
      title="No Flag Configuration to promote"
    />
  );
}
