import { LEGACY_ANALYSIS_VERSION, type RunCommitments } from "@splitch/contracts";
import type { PanelExperimentRun } from "@splitch/control-plane-sdk/panel-experiments";

/**
 * Display helpers for frozen Run commitments (ADR-0059).
 * Legacy Runs are explicitly labeled `legacy-unversioned` and never display
 * an invented target or planned duration.
 */
export function RunCommitmentsChip({ commitments }: { commitments: RunCommitments | undefined }) {
  if (!commitments) return null;
  if (commitments.analysis_version_source === "legacy") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-md border border-warning/40 bg-warning-muted px-2.5 py-1 font-mono text-warning-foreground text-xs">
        {commitments.analysis_version} · legacy
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted/50 px-2.5 py-1 font-mono text-muted-foreground text-xs">
      {commitments.analysis_version}
    </span>
  );
}

export function RunCommitmentsSummary({
  commitments,
}: {
  commitments: RunCommitments | undefined;
}) {
  if (!commitments) return null;
  if (commitments.analysis_version_source === "legacy") {
    return (
      <p className="mt-2 max-w-[70ch] text-muted-foreground text-xs leading-relaxed">
        Legacy Run read under{" "}
        <code className="font-mono text-foreground">{commitments.analysis_version}</code> with no
        recorded sequential target or planned duration commitment.
      </p>
    );
  }
  const durationText = formatPlannedDuration(
    commitments.planned_duration_days,
    commitments.planned_duration_override_reason,
  );
  const targetText =
    commitments.target_n !== null
      ? ` · target n ${commitments.target_n.toLocaleString("en-US")} (${commitments.target_n_source ?? "default"})`
      : "";
  return (
    <p className="mt-2 max-w-[70ch] text-muted-foreground text-xs leading-relaxed">
      Frozen commitments:{" "}
      <code className="font-mono text-foreground">{commitments.analysis_version}</code>
      {" · "}
      {durationText}
      {targetText}.
    </p>
  );
}

export function formatRunAnalysisVersion(run: PanelExperimentRun): string | null {
  if (run.analysisVersion === undefined) return null;
  return run.analysisVersion ?? `${LEGACY_ANALYSIS_VERSION} (legacy)`;
}

export function formatRunPlannedDuration(run: PanelExperimentRun): string | null {
  if (run.plannedDurationDays === undefined) return null;
  if (run.plannedDurationDays === null) return "None recorded (legacy)";
  return formatPlannedDuration(run.plannedDurationDays, run.plannedDurationOverrideReason ?? null);
}

function formatPlannedDuration(days: number, overrideReason: string | null): string {
  const base = `${days} ${days === 1 ? "day" : "days"} planned`;
  return overrideReason ? `${base} (override: ${overrideReason})` : base;
}
