import assert from "node:assert/strict";
import { output } from "./tinybird-process.mjs";

export const APP = "app_attention_proof";
export const OTHER = "app_attention_proof_other";
export const ENVIRONMENT = "env_attention_proof";
const EXPERIMENT = "exp_attention_proof";
export const RUN = "run_attention_proof";
export const OTHER_RUN = "run_attention_sibling";
export const RETENTION_RUN = "run_attention_retention";
export const ENTITY = `app-v1:${"1".repeat(64)}`;

export async function createRunAttentionFixture(cwd, shiftMs) {
  const clock = (text) => new Date(shiftMs(Date.parse(text))).toISOString();
  const startedAt = clock("2026-07-04T00:00:00Z");
  const cutoff = clock("2026-07-05T00:00:00Z");
  const nextCutoff = clock("2026-07-06T00:00:00Z");
  const readAt = clock("2026-07-12T00:00:00Z").slice(0, -1).replace("T", " ");
  const scoped = { environment_id: ENVIRONMENT, experiment_id: EXPERIMENT };

  const append = (table, row) =>
    output(
      "tb",
      ["--no-version-warning", "datasource", "append", table, "--events", JSON.stringify(row)],
      cwd,
    );

  const snapshot = (appId, runId, metricType = "binomial") => ({
    ...scoped,
    app_id: appId,
    run_id: runId,
    config_hash: "sha256:attention-proof",
    started_at: startedAt,
    snapshot_at: startedAt,
    confidence_level: 0.95,
    horizon: "sequential",
    allocation: '{"control":50,"treatment":50}',
    control_variant: "control",
    control_variant_id: "var_control",
    decision_family: "[]",
    guardrail_decisions: "[]",
    dimensions: "[]",
    metric_query_config: JSON.stringify([
      {
        metric_type: metricType,
        event_definition_id: `event_${runId}`,
        cuped_lookback_ms: 86_400_000,
      },
    ]),
  });
  await append("run_snapshots", snapshot(APP, RUN));
  await append("run_snapshots", snapshot(APP, OTHER_RUN));
  await append("run_snapshots", snapshot(APP, RETENTION_RUN, "retention"));
  await append("run_snapshots", snapshot(OTHER, RUN));

  const exposureSnapshot = (appId, runId, watermark, hash = ENTITY) => ({
    ...scoped,
    app_id: appId,
    run_id: runId,
    id_type: "user",
    variant: "control",
    targeting_key_hash: hash,
    entity_family_hash: hash,
    first_exposure_ts: startedAt,
    first_server_received_at: startedAt,
    first_ingest_ts: startedAt,
    snapshot_ts: watermark,
    watermark_ts: watermark,
  });
  await append("deduped_exposures", exposureSnapshot(APP, RUN, cutoff));
  await append("deduped_exposures", exposureSnapshot(APP, OTHER_RUN, cutoff));
  await append("deduped_exposures", exposureSnapshot(APP, RETENTION_RUN, cutoff));
  await append("deduped_exposures", exposureSnapshot(OTHER, RUN, cutoff));

  async function versions(appId) {
    const keys = [RUN, OTHER_RUN, RETENTION_RUN].map((runId) => [ENVIRONMENT, EXPERIMENT, runId]);
    const data = await endpoint(cwd, "analysis_run_attention_evidence", {
      app_id: appId,
      run_keys: JSON.stringify(keys),
      read_at: readAt,
    });
    assert.equal(data.length, appId === APP ? 3 : 1);
    assert.ok(data.every((row) => row.app_id === appId && row.environment_id === ENVIRONMENT));
    for (const row of data) assert.match(row.evidence_version, /^\d+$/u);
    return Object.fromEntries(data.map((row) => [row.run_id, row.evidence_version]));
  }

  async function exposures(appId) {
    return endpoint(cwd, "analysis_deduped_exposures", {
      app_id: appId,
      environment_id: ENVIRONMENT,
      experiment_id: EXPERIMENT,
      run_id: RUN,
      ingest_watermark_ts: (appId === APP ? nextCutoff : cutoff).slice(0, -1).replace("T", " "),
    });
  }

  const raw = {
    ...scoped,
    app_id: APP,
    run_id: RUN,
    id_type: "user",
    variant: "control",
    type: "exposure",
    dedup_key: "attention-queued",
    event_id: "attention-queued",
    source_id: "attention-proof",
    targeting_key_hash: ENTITY,
    entity_family_hash: ENTITY,
    server_received_at: startedAt,
    exposure_at: startedAt,
    counterfactual: 0,
    is_holdover: 0,
  };
  return {
    append,
    versions,
    exposures,
    snapshot,
    exposureSnapshot,
    raw,
    startedAt,
    cutoff,
    nextCutoff,
    readAt,
    cwd,
  };
}

async function endpoint(cwd, pipe, params) {
  const json = await output(
    "tb",
    [
      "--no-version-warning",
      "endpoint",
      "data",
      pipe,
      "--format",
      "json",
      ...Object.entries(params).flatMap(([key, value]) => [`--${key}`, value]),
    ],
    cwd,
  );
  return JSON.parse(json).data;
}
