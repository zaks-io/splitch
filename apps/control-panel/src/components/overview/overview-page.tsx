import type { AppOverviewResponse } from "@splitch/contracts";
import { ActiveEnvironmentBadge } from "#components/environments/active-environment-badge";
import { OverviewCalmState } from "#components/overview/overview-calm-state";
import { OverviewDecisionCard } from "#components/overview/overview-decision-card";
import { OverviewEnvironmentCard } from "#components/overview/overview-environment-card";
import { OverviewFailureCard } from "#components/overview/overview-failure-card";
import { OverviewFlagChangesCard } from "#components/overview/overview-flag-changes-card";
import { OverviewNoDataCard } from "#components/overview/overview-no-data-card";
import { OverviewUnavailable } from "#components/overview/overview-unavailable";
import { isCalmOverview } from "#lib/overview/overview-view";

export function OverviewPage({
  env,
  guarded = false,
  onRetry,
  overview,
  scopeHref,
  temporary,
}: {
  env: string;
  guarded?: boolean;
  onRetry: () => void;
  overview: AppOverviewResponse;
  scopeHref: string;
  temporary: boolean;
}) {
  const { experiments } = overview;
  // Calm is a positive finding, not the absence of one: it requires every section
  // to have been read successfully and to be empty (ADR-0036).
  const calm = isCalmOverview({
    experiments,
    flagChangesTruncated: overview.flagConfiguration.readTruncated,
    recentlyChanged: overview.flagConfiguration.recentlyChanged,
  });

  return (
    <section aria-labelledby="overview-title" className="grid gap-6" data-overview="ready">
      <header className="grid gap-2">
        <ActiveEnvironmentBadge env={env} guarded={guarded} />
        <h1 className="font-semibold text-3xl text-foreground tracking-tight" id="overview-title">
          Overview
        </h1>
      </header>

      <div className="grid gap-4 lg:grid-cols-2">
        {calm ? (
          <div className="lg:col-span-2" data-overview-state="calm">
            <OverviewCalmState scopeHref={scopeHref} temporary={temporary} />
          </div>
        ) : (
          <>
            {experiments.status === "unavailable" || experiments.unavailableRuns ? (
              <div className="lg:col-span-2">
                <OverviewUnavailable
                  experiments={experiments}
                  onRetry={onRetry}
                  scopeHref={scopeHref}
                />
              </div>
            ) : null}
            {experiments.status === "ok" ? (
              <>
                <OverviewDecisionCard experiments={experiments} scopeHref={scopeHref} />
                <OverviewFailureCard experiments={experiments} scopeHref={scopeHref} />
              </>
            ) : null}
            <OverviewFlagChangesCard
              changedCount={overview.flagConfiguration.changedCount}
              readLimit={overview.flagConfiguration.readLimit}
              readTruncated={overview.flagConfiguration.readTruncated}
              recentlyChanged={overview.flagConfiguration.recentlyChanged}
              scopeHref={scopeHref}
              windowDays={overview.flagConfiguration.windowDays}
            />
            {experiments.status === "ok" && experiments.noData.length > 0 ? (
              <OverviewNoDataCard experiments={experiments} scopeHref={scopeHref} />
            ) : null}
          </>
        )}
        <OverviewEnvironmentCard
          environmentKey={overview.environment.key}
          name={overview.environment.name}
          policy={overview.environment.policy}
          scopeHref={scopeHref}
        />
      </div>
    </section>
  );
}
