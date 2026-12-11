import { createHash } from "node:crypto";
import { LOCAL_E2E_RUN_CONFIG, LOCAL_E2E_RUN_TIMELINE } from "./local-e2e-run-config.mjs";

/**
 * Tinybird-shaped inputs the local Analysis stub serves, one entry per seeded Run.
 *
 * Counts are deliberately distinct per Run so a Results read that served the
 * wrong Run's rows shows up as a wrong number rather than hiding behind a
 * matching shape.
 */
export const LOCAL_E2E_ANALYSIS_INPUTS = Object.freeze([
  analysisInput(
    "env_checkout_dev_e2e",
    "experiment_checkout_dev_e2e",
    "run_checkout_dev_e2e",
    { control: 10, treatment: 10 },
    {
      configHash: LOCAL_E2E_RUN_CONFIG.hash.dev,
      allocation: LOCAL_E2E_RUN_CONFIG.allocation.checkoutExpanded,
    },
  ),
  analysisInput(
    "env_checkout_prod_e2e",
    "experiment_checkout_prod_e2e",
    "run_checkout_prod_e2e",
    { control: 19, treatment: 1 },
    { configHash: LOCAL_E2E_RUN_CONFIG.hash.prod },
  ),
  // The dev Experiment's frozen earlier Run.
  analysisInput(
    "env_checkout_dev_e2e",
    "experiment_checkout_dev_e2e",
    "run_checkout_dev_previous_e2e",
    { control: 6, treatment: 6 },
    {
      configHash: LOCAL_E2E_RUN_CONFIG.hash.devPrevious,
      startedAt: LOCAL_E2E_RUN_TIMELINE.previousStartedAt,
    },
  ),
  // #200 replaced this fixture's previously-obvious split (5/100 vs 80/100
  // conversions) with these "more realistic" counts, but 300/1500 vs
  // 315/1500 never actually clears the 95% significance bar under the real
  // Stats Engine (verified: is_significant: false, p=1) — it shipped anyway
  // because Control Panel E2E is skipped on pull requests. 370 clears the bar
  // (verified: is_significant: true, p ~= 0.0479) but sits on a knife edge
  // against the 0.05 threshold; 375 was chosen for a defensible margin
  // instead (verified: p ~= 0.026).
  analysisInput(
    "env_checkout_dev_e2e",
    "experiment_checkout_significance_e2e",
    "run_checkout_significance_e2e",
    { control: 1_500, treatment: 1_500 },
    {
      configHash: LOCAL_E2E_RUN_CONFIG.hash.significance,
      decisionMetric: "checkout-conversion",
      conversions: { control: 300, treatment: 375 },
    },
  ),
  analysisInput(
    "env_checkout_dev_e2e",
    "experiment_checkout_conclusion_e2e",
    "run_checkout_conclusion_e2e",
    { control: 1_500, treatment: 1_500 },
    {
      configHash: LOCAL_E2E_RUN_CONFIG.hash.conclusion,
      decisionMetric: "checkout-conversion",
      conversions: { control: 300, treatment: 375 },
    },
  ),
  analysisInput(
    "env_checkout_prod_e2e",
    "experiment_checkout_srm_e2e",
    "run_checkout_srm_e2e",
    { control: 140, treatment: 60 },
    {
      configHash: LOCAL_E2E_RUN_CONFIG.hash.srm,
      decisionMetric: "checkout-conversion",
      conversions: { control: 20, treatment: 12 },
    },
  ),
  // SPL-189: the same 7:3 imbalance as the SRM fixture above (scaled 1.5x so the
  // counts stay distinct per this module's invariant), reused on a Run whose
  // frozen control_variant_id is absent from its own variant_set (see the D1
  // seed). One Run firing both an unresolvable Control and a confirmed SRM is
  // exactly the case the two alert cards have to stay distinguishable on.
  analysisInput(
    "env_checkout_integrity_e2e",
    "experiment_checkout_integrity_e2e",
    "run_checkout_integrity_e2e",
    { control: 210, treatment: 90 },
    {
      configHash: LOCAL_E2E_RUN_CONFIG.hash.integrity,
      decisionMetric: "checkout-conversion",
      conversions: { control: 30, treatment: 18 },
    },
  ),
  // Clean and decidable on every gate check, with a Guardrail Metric breached.
  // Guardrails deliberately do not gate, so this is the state where the ship
  // control sits next to a known regression.
  analysisInput(
    "env_checkout_dev_e2e",
    "experiment_checkout_guardrail_e2e",
    "run_checkout_guardrail_e2e",
    { control: 1_500, treatment: 1_500 },
    {
      configHash: LOCAL_E2E_RUN_CONFIG.hash.guardrail,
      decisionMetric: "checkout-conversion",
      conversions: { control: 300, treatment: 318 },
      guardrailMetric: "checkout-reliability",
      guardrailConversions: { control: 1_350, treatment: 900 },
    },
  ),
]);

function analysisInput(environmentId, experimentId, runId, counts, options = {}) {
  if (typeof options.configHash !== "string") {
    throw new Error(`local-e2e analysis fixture ${runId} is missing its D1 Run config hash`);
  }
  const decisionFamily = options.decisionMetric
    ? [{ metric_id: options.decisionMetric, variant: "treatment" }]
    : [];
  const guardrailDecisions = options.guardrailMetric
    ? [
        {
          metric_id: options.guardrailMetric,
          variant: "treatment",
          downside_threshold_pct: -10,
          guardrail_locked_at_run_start: true,
          threshold_locked_at_run_start: true,
        },
      ]
    : [];
  const metricSeries = [
    { metricId: options.decisionMetric, conversions: options.conversions },
    { metricId: options.guardrailMetric, conversions: options.guardrailConversions },
  ].filter((series) => series.metricId !== undefined && series.conversions !== undefined);
  const appId = "app_checkout_e2e";
  const startedAt = options.startedAt ?? LOCAL_E2E_RUN_TIMELINE.startedAt;
  const runInput = {
    run_id: runId,
    confidence_level: 0.95,
    horizon: "sequential",
    allocation: JSON.stringify(options.allocation ?? LOCAL_E2E_RUN_CONFIG.allocation.checkout),
    control_variant: "control",
    decision_family: JSON.stringify(decisionFamily),
    guardrail_decisions: JSON.stringify(guardrailDecisions),
    // Binomial Metrics throughout, so every knob is the engine default and no
    // Metric needs an entry here.
    metric_variance_config: "[]",
    // Every analyzed Metric must appear here or the Analysis Worker refuses the
    // Run outright (assertMetricQueryCoverage). Binomial end-to-end, so the
    // event binding is nominal and the windows are unbounded.
    metric_query_config: JSON.stringify(
      metricSeries.map((series) => ({
        metric_id: series.metricId,
        metric_type: "binomial",
        event_definition_id: `event_${series.metricId}`,
        event_field_name: null,
        window_duration_ms: 0,
        cuped_lookback_ms: 0,
      })),
    ),
    started_at: startedAt,
    dimensions: "[]",
    config_hash: options.configHash,
    data_watermark: LOCAL_E2E_RUN_TIMELINE.dataWatermark,
    // The seeded D1 Runs predate Run commitments, so they read as legacy (ADR-0059).
    analysis_version: null,
    target_n: null,
    target_n_source: null,
    planned_duration_days: null,
    planned_duration_override_reason: null,
    pre_registration: null,
  };
  const exposures = Object.entries(counts).flatMap(([variant, count]) =>
    Array.from({ length: count }, (_, index) => ({
      app_id: appId,
      targeting_key_hash: `${environmentId}-${variant}-${index}`,
      environment_id: environmentId,
      id_type: "user",
      run_id: runId,
      variant,
      first_exposure_ts: startedAt,
      window_anchor: startedAt,
      dimension_values: "{}",
    })),
  );
  const metricValues = metricSeries.flatMap((series) =>
    Object.entries(series.conversions).flatMap(([variant, count]) =>
      Array.from({ length: count }, (_, index) => ({
        targeting_key_hash: `${environmentId}-${variant}-${index}`,
        run_id: runId,
        metric_id: series.metricId,
        metric_type: "binomial",
        value: 1,
        in_window: 1,
      })),
    ),
  );
  const evidenceVersion = createHash("sha256")
    .update(JSON.stringify([runInput, exposures, metricValues]))
    .digest("hex");
  return {
    appId,
    environmentId,
    experimentId,
    runId,
    counts,
    runInput,
    exposures,
    metricValues,
    evidenceVersion,
  };
}
