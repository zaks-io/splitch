import type {
  GuardrailDecision,
  MetricQueryConfig,
  MetricVarianceConfig,
} from "@splitch/contracts";
import type { EnvScope } from "@splitch/db";
import type { RunRow } from "./experiment-model";

export interface RunSnapshotRow {
  app_id: string;
  environment_id: string;
  experiment_id: string;
  run_id: string;
  started_at: string;
  snapshot_at: string;
  confidence_level: number;
  horizon: string;
  target_n: number | null;
  sample_size_locked: number | null;
  analysis_version: string | null;
  target_n_source: string | null;
  planned_duration_days: number | null;
  planned_duration_override_reason: string | null;
  /** JSON PreRegistration or null when Start omitted it. */
  pre_registration: string | null;
  allocation: string;
  control_variant: string;
  control_variant_id: string;
  activation_metric_id: string | null;
  decision_family: string;
  guardrail_decisions: string;
  metric_query_config: string;
  metric_variance_config: string;
  dimensions: string;
  config_hash: string;
}

export interface RunSnapshotOverrides {
  guardrailDecisions?: GuardrailDecision[];
  metricVarianceConfig?: MetricVarianceConfig[];
}

export function runSnapshotRow(
  run: Pick<
    RunRow,
    | "id"
    | "experimentId"
    | "startedAt"
    | "confidenceLevel"
    | "horizon"
    | "targetN"
    | "sampleSizeLocked"
    | "analysisVersion"
    | "targetNSource"
    | "plannedDurationDays"
    | "plannedDurationOverrideReason"
    | "preRegistration"
    | "allocation"
    | "variantSet"
    | "controlVariantId"
    | "activationMetricId"
    | "decisionFamily"
    | "guardrailDecisions"
    | "metricVarianceConfig"
    | "configHash"
  >,
  scope: EnvScope,
  metricQueryConfig: MetricQueryConfig[],
  snapshotAt: string,
  overrides?: RunSnapshotOverrides,
): RunSnapshotRow {
  const variants = parseVariantSet(run.variantSet);
  const controlVariant = variants.find((variant) => variant.id === run.controlVariantId);
  if (!controlVariant) {
    throw new Error(
      `Run ${run.id} Control Variant ${run.controlVariantId} is absent from variantSet`,
    );
  }
  const allocation = parseAllocation(run.allocation);
  return {
    app_id: scope.appId,
    environment_id: scope.environmentId,
    experiment_id: run.experimentId,
    run_id: run.id,
    started_at: run.startedAt,
    snapshot_at: snapshotAt,
    confidence_level: run.confidenceLevel,
    horizon: run.horizon,
    target_n: run.targetN,
    sample_size_locked: run.sampleSizeLocked,
    // Null on a legacy Run: Analysis reads that as the labeled legacy version
    // with no target or duration commitment (ADR-0059).
    analysis_version: run.analysisVersion,
    target_n_source: run.targetNSource,
    planned_duration_days: run.plannedDurationDays,
    planned_duration_override_reason: run.plannedDurationOverrideReason,
    pre_registration: run.preRegistration,
    allocation: run.allocation,
    control_variant: controlVariant.name,
    control_variant_id: run.controlVariantId,
    activation_metric_id: run.activationMetricId,
    // D1 stores MetricRef[]; analysis reads DecisionFamilyMember[]. Expand here
    // so Tinybird never holds the D1 shape (SPL-302).
    decision_family: analysisDecisionFamily(run.decisionFamily, allocation, controlVariant.name),
    // Start freezes GuardrailDecision[] directly (thresholds and all), so this
    // only has to reject the pre-freeze MetricRef shape rather than convert it.
    // Mid-Run measurement edits pass overrides that preserve locked guardrails
    // and variance rules while appending exploratory metrics/guardrails.
    guardrail_decisions: overrides?.guardrailDecisions
      ? JSON.stringify(overrides.guardrailDecisions)
      : analysisGuardrailDecisions(run.guardrailDecisions),
    metric_query_config: JSON.stringify(metricQueryConfig),
    metric_variance_config: overrides?.metricVarianceConfig
      ? JSON.stringify(overrides.metricVarianceConfig)
      : run.metricVarianceConfig,
    // Dimension config has no backing data until SPL-183 lands.
    dimensions: "[]",
    config_hash: run.configHash,
  };
}

function parseVariantSet(raw: string): Array<{ id: string; name: string }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new Error("Run variantSet is unparseable", { cause });
  }
  if (
    !Array.isArray(parsed) ||
    parsed.some(
      (variant) =>
        !variant ||
        typeof variant !== "object" ||
        typeof (variant as { id?: unknown }).id !== "string" ||
        typeof (variant as { name?: unknown }).name !== "string",
    )
  ) {
    throw new Error("Run variantSet is unparseable");
  }
  return parsed as Array<{ id: string; name: string }>;
}

function parseAllocation(raw: string): Record<string, number> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new Error("Run allocation is unparseable", { cause });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Run allocation is unparseable");
  }
  const allocation: Record<string, number> = {};
  for (const [variant, share] of Object.entries(parsed)) {
    if (typeof share !== "number") throw new Error("Run allocation is unparseable");
    allocation[variant] = share;
  }
  return allocation;
}

/**
 * Expand D1 `MetricRef[]` into the Stats-engine `DecisionFamilyMember[]` the
 * analysis_run_inputs pipe must return. Already-stats-shaped JSON is passed
 * through so a reconciled snapshot is not double-expanded.
 */
function analysisDecisionFamily(
  raw: string,
  allocation: Record<string, number>,
  controlVariant: string,
): string {
  const parsed = parseJsonArray(raw, "decision_family");
  if (parsed.length === 0) return "[]";
  if (parsed.every(isDecisionFamilyMember)) return JSON.stringify(parsed);
  if (!parsed.every(isMetricRef)) {
    throw new Error("Run decision_family is neither MetricRef[] nor DecisionFamilyMember[]");
  }
  const treatments = Object.keys(allocation)
    .filter((variant) => variant !== controlVariant)
    .sort();
  if (treatments.length === 0) {
    throw new Error("Run decision_family needs a non-Control Variant in allocation");
  }
  return JSON.stringify(
    parsed.flatMap((ref) => treatments.map((variant) => ({ metric_id: ref.metricId, variant }))),
  );
}

/**
 * Runs started before Start froze thresholds hold `MetricRef[]`, which carries
 * no bound. Shipping those as an empty guardrail set is what let every guardrail
 * check pass silently; refuse the snapshot instead so the gap is visible
 * (ADR-0036). Such a Run has to be re-Started to be analyzable.
 */
function analysisGuardrailDecisions(raw: string): string {
  const parsed = parseJsonArray(raw, "guardrail_decisions");
  if (parsed.length === 0) return "[]";
  if (parsed.every(isGuardrailDecision)) return JSON.stringify(parsed);
  if (parsed.every(isMetricRef)) {
    throw new Error(
      "Run guardrail_decisions froze MetricRef[] with no thresholds; the Run predates guardrail freezing and must be re-Started",
    );
  }
  throw new Error("Run guardrail_decisions is neither MetricRef[] nor GuardrailDecision[]");
}

function parseJsonArray(raw: string, field: string): unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new Error(`Run ${field} is unparseable`, { cause });
  }
  if (!Array.isArray(parsed)) throw new Error(`Run ${field} is unparseable`);
  return parsed;
}

function isMetricRef(value: unknown): value is { metricId: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { metricId?: unknown }).metricId === "string" &&
    (value as { metric_id?: unknown }).metric_id === undefined
  );
}

function isDecisionFamilyMember(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { metric_id?: unknown }).metric_id === "string" &&
    typeof (value as { variant?: unknown }).variant === "string"
  );
}

function isGuardrailDecision(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { metric_id?: unknown }).metric_id === "string" &&
    typeof (value as { variant?: unknown }).variant === "string" &&
    typeof (value as { downside_threshold_pct?: unknown }).downside_threshold_pct === "number" &&
    typeof (value as { guardrail_locked_at_run_start?: unknown }).guardrail_locked_at_run_start ===
      "boolean" &&
    typeof (value as { threshold_locked_at_run_start?: unknown }).threshold_locked_at_run_start ===
      "boolean"
  );
}
