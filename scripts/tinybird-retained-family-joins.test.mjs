import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const ANALYSIS_METRIC_PIPES = [
  "analysis_metric_values",
  "analysis_metric_values_batch",
  "analysis_ratio_metric_values",
  "analysis_pre_period_covariates",
  "analysis_pre_period_covariates_batch",
];

test("every deployed analysis aggregation joins retained epochs by App family without OR fallback", () => {
  for (const name of ANALYSIS_METRIC_PIPES) {
    const pipe = readFileSync(`infra/tinybird/pipes/${name}.pipe`, "utf8");
    assert.match(pipe, /events\.entity_family_hash\s*=\s*exposures\.entity_family_hash/u, name);
    assert.doesNotMatch(
      pipe,
      /startsWith\([^)]*targeting_key_hash,\s*'local-v1:'\)/u,
      `${name} must use pure equi-hash entity_family_hash joins without local-v1 OR fallback`,
    );
    assert.doesNotMatch(
      pipe,
      /JSONExtractRaw\(\s*(?:events\.)?fields\b/u,
      `${name} must read numeric Metric values from numeric_fields rather than JSONExtractRaw(fields, ...)`,
    );
    assert.doesNotMatch(
      pipe,
      /JSONHas\(\s*(?:events\.)?fields\b/u,
      `${name} must check numeric Metric field presence via mapContains(numeric_fields, ...) rather than JSONHas(fields, ...)`,
    );
  }
});

test("no Tinybird pipe computes splitByChar at query time or joins tombstones inside MVs", () => {
  for (const folder of ["pipes", "copies", "materializations"]) {
    const dir = join("infra/tinybird", folder);
    for (const file of readdirSync(dir).filter((entry) => entry.endsWith(".pipe"))) {
      const content = readFileSync(join(dir, file), "utf8");
      assert.doesNotMatch(
        content,
        /\bsplitByChar\s*\(/u,
        `${folder}/${file} must use persisted targeting_key_version rather than splitByChar`,
      );
    }
  }
  for (const mv of [
    "materialize_deduped_metric_events.pipe",
    "materialize_environment_exposure_status.pipe",
  ]) {
    const content = readFileSync(join("infra/tinybird/materializations", mv), "utf8");
    assert.doesNotMatch(
      content,
      /app_identity_generation_tombstones/u,
      `${mv} must not join app_identity_generation_tombstones at materialization time`,
    );
  }
});

test("Activation and Exposure pipes join retained epochs by entity_family_hash instead of targeting_key_hash", () => {
  const activationRows = readFileSync("infra/tinybird/pipes/analysis_activation_rows.pipe", "utf8");
  assert.match(
    activationRows,
    /raw_mins\.entity_family_hash\s*=\s*exposures\.entity_family_hash/u,
    "analysis_activation_rows exposure_facts",
  );
  assert.match(
    activationRows,
    /exposure_facts\.entity_family_hash\s*=\s*candidates\.entity_family_hash/u,
    "analysis_activation_rows pairwise_eligibility",
  );
  assert.match(
    activationRows,
    /exposures\.entity_family_hash\s*=\s*candidates\.entity_family_hash/u,
    "analysis_activation_rows activated_membership",
  );
  assert.match(
    activationRows,
    /pairwise\.entity_family_hash\s*=\s*membership\.entity_family_hash/u,
    "analysis_activation_rows earliest_post_exposure",
  );
  assert.doesNotMatch(
    activationRows,
    /targeting_key_hash\s*=/u,
    "analysis_activation_rows must not join on targeting_key_hash",
  );

  const metricBatch = readFileSync(
    "infra/tinybird/pipes/analysis_metric_values_batch.pipe",
    "utf8",
  );
  assert.match(
    metricBatch,
    /exposures\.entity_family_hash\s*=\s*candidates\.entity_family_hash/u,
    "analysis_metric_values_batch activation_anchors",
  );
  assert.match(
    metricBatch,
    /anchors\.entity_family_hash\s*=\s*exposures\.entity_family_hash/u,
    "analysis_metric_values_batch scoped_exposures",
  );
  assert.doesNotMatch(
    metricBatch,
    /targeting_key_hash\s*=/u,
    "analysis_metric_values_batch must not join on targeting_key_hash",
  );

  const copyPipe = readFileSync("infra/tinybird/copies/cp_deduped_exposures.pipe", "utf8");
  assert.match(
    copyPipe,
    /facts\.entity_family_hash\s*=\s*candidates\.entity_family_hash/u,
    "cp_deduped_exposures live_eligibility",
  );
  assert.doesNotMatch(
    copyPipe,
    /targeting_key_hash\s*=/u,
    "cp_deduped_exposures must not join on targeting_key_hash",
  );
});

test("metric_event_claim_retention_backfill pre-filters metric_events by retained_after before grouping", () => {
  const backfill = readFileSync(
    "infra/tinybird/pipes/metric_event_claim_retention_backfill.pipe",
    "utf8",
  );
  assert.match(
    backfill,
    /FROM\s+metric_events\s+WHERE\s+server_received_at\s*>=\s*\{\{\s*DateTime64\(retained_after\)\s*\}\}\s+GROUP\s+BY\s+dedup_key/u,
  );
});
