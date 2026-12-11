import type { TargetNSource } from "@splitch/contracts";

/**
 * Optional Run commitment fields on `PanelExperimentRun` (ADR-0059). Kept
 * optional on the wire so the Panel tolerates an older Control Plane during
 * rollout; current Control Plane builds always emit all four (nullable for
 * legacy Runs, never invented).
 */
export interface PanelRunCommitmentFields {
  analysisVersion?: string | null;
  targetNSource?: TargetNSource | null;
  plannedDurationDays?: number | null;
  plannedDurationOverrideReason?: string | null;
}

export function parsePanelRunCommitments(
  input: Record<string, unknown>,
): { ok: true; value: PanelRunCommitmentFields } | { ok: false } {
  const analysisVersion = parseOptionalNullableString(input.analysisVersion);
  if (!analysisVersion.ok) return { ok: false };
  const targetNSource = parseOptionalTargetNSource(input.targetNSource);
  if (!targetNSource.ok) return { ok: false };
  const plannedDurationDays = parseOptionalPlannedDuration(input.plannedDurationDays);
  if (!plannedDurationDays.ok) return { ok: false };
  const plannedDurationOverrideReason = parseOptionalNullableString(
    input.plannedDurationOverrideReason,
  );
  if (!plannedDurationOverrideReason.ok) return { ok: false };
  return {
    ok: true,
    value: {
      ...(analysisVersion.present ? { analysisVersion: analysisVersion.value } : {}),
      ...(targetNSource.present ? { targetNSource: targetNSource.value } : {}),
      ...(plannedDurationDays.present ? { plannedDurationDays: plannedDurationDays.value } : {}),
      ...(plannedDurationOverrideReason.present
        ? { plannedDurationOverrideReason: plannedDurationOverrideReason.value }
        : {}),
    },
  };
}

function parseOptionalNullableString(
  value: unknown,
):
  | { ok: true; present: false }
  | { ok: true; present: true; value: string | null }
  | { ok: false } {
  if (value === undefined) return { ok: true, present: false };
  if (value === null || (typeof value === "string" && value.length > 0)) {
    return { ok: true, present: true, value };
  }
  return { ok: false };
}

function parseOptionalTargetNSource(
  value: unknown,
):
  | { ok: true; present: false }
  | { ok: true; present: true; value: TargetNSource | null }
  | { ok: false } {
  if (value === undefined) return { ok: true, present: false };
  if (value === null || value === "caller" || value === "default") {
    return { ok: true, present: true, value };
  }
  return { ok: false };
}

function parseOptionalPlannedDuration(
  value: unknown,
):
  | { ok: true; present: false }
  | { ok: true; present: true; value: number | null }
  | { ok: false } {
  if (value === undefined) return { ok: true, present: false };
  if (value === null || (typeof value === "number" && Number.isInteger(value) && value > 0)) {
    return { ok: true, present: true, value };
  }
  return { ok: false };
}
