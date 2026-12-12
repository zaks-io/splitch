import assert from "node:assert/strict";
import { output } from "./tinybird-process.mjs";

import {
  APP,
  createRunAttentionFixture,
  ENTITY,
  ENVIRONMENT,
  OTHER,
  OTHER_RUN,
  RATIO_RUN,
  RETENTION_RUN,
  RUN,
} from "./tinybird-run-attention-fixture.mjs";

const QUEUED_ENTITY = `app-v1:${"3".repeat(64)}`;

export async function proveRunAttentionEvidence(cwd, shiftMs) {
  const fixture = await createRunAttentionFixture(cwd, shiftMs);
  const isolatedApp = await fixture.versions(OTHER);
  const configured = await proveQueuedEvidence(fixture);
  await provePrivacyEvidence(fixture, configured, isolatedApp);
  console.log(
    "✓ Run attention evidence: queued Exposure and Metric Events, configuration, privacy, and App isolation",
  );
}

async function proveQueuedEvidence(fixture) {
  const {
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
  } = fixture;
  const initial = await versions(APP);
  assert.deepEqual(
    await versions(APP),
    initial,
    "unchanged evidence produces identical per-Run versions",
  );

  await append("raw_events", {
    ...raw,
    targeting_key_hash: QUEUED_ENTITY,
    entity_family_hash: QUEUED_ENTITY,
    ingest_ts: nextCutoff,
  });
  assert.deepEqual(
    await versions(APP),
    initial,
    "queued fact newer than the Results cutoff is not visible",
  );

  await append("raw_events", {
    ...raw,
    variant: "treatment",
    dedup_key: "attention-at-cutoff",
    ingest_ts: cutoff,
  });
  const atCutoff = await versions(APP);
  assert.notEqual(
    atCutoff[RUN],
    initial[RUN],
    "a queued Exposure at the inclusive cutoff changes its Run",
  );
  assert.equal(atCutoff[OTHER_RUN], initial[OTHER_RUN]);

  // Preserve ENTITY's __multiple__ conflict in the advanced snapshot so advancing the
  // cutoff reveals QUEUED_ENTITY without altering ENTITY's canonical variant.
  await append("deduped_exposures", {
    ...exposureSnapshot(APP, RUN, nextCutoff, ENTITY),
    variant: "__multiple__",
  });
  const revealedExposures = await exposures(APP);
  assert.deepEqual(
    Object.fromEntries(revealedExposures.map((row) => [row.targeting_key_hash, row.variant])),
    { [ENTITY]: "__multiple__", [QUEUED_ENTITY]: "control" },
    "advancing the cutoff keeps quarantined ENTITY and reveals the queued Exposure",
  );
  const advanced = await versions(APP);
  assert.notEqual(advanced[RUN], atCutoff[RUN], "advancing the cutoff reveals the queued Exposure");
  assert.notEqual(
    advanced[RETENTION_RUN],
    atCutoff[RETENTION_RUN],
    "Retention maturity follows the cutoff even when its source rows are unchanged",
  );
  assert.equal(
    advanced[OTHER_RUN],
    initial[OTHER_RUN],
    "an unrelated Run's cutoff does not dirty identical evidence",
  );

  const metric = {
    app_id: APP,
    environment_id: ENVIRONMENT,
    event_definition_id: `event_${RUN}`,
    event_definition_version_id: "version_attention",
    event_name: "attention_event",
    id_type: "user",
    targeting_key_hash: ENTITY,
    entity_family_hash: ENTITY,
    dedup_key: "attention-metric",
    event_id: "attention-metric",
    fields: "{}",
    dimensions: "{}",
    server_received_at: startedAt,
    ingest_ts: nextCutoff,
  };
  await append("metric_events", metric);
  const withMetric = await versions(APP);
  assert.notEqual(
    withMetric[RUN],
    advanced[RUN],
    "a queued Metric Event on the inclusive cutoff changes its Run",
  );
  assert.equal(withMetric[OTHER_RUN], initial[OTHER_RUN]);
  await append("metric_events", { ...metric, ingest_ts: readAt });
  assert.deepEqual(
    await versions(APP),
    withMetric,
    "a later physical retry leaves canonical Metric evidence unchanged",
  );

  await append("metric_events", {
    ...metric,
    dedup_key: "attention-at-upper-bound",
    server_received_at: readAt,
    ingest_ts: nextCutoff,
  });
  await append("metric_events", {
    ...metric,
    dedup_key: "attention-unbound",
    event_definition_id: "event_other_definition",
  });
  assert.deepEqual(
    await versions(APP),
    withMetric,
    "the exact read-time boundary and unbound Event Definitions exclude these Metric Events",
  );

  await append("run_snapshots", {
    ...snapshot(APP, RUN),
    config_hash: "sha256:attention-new-config",
    analysis_version: "analysis-v2",
    snapshot_at: nextCutoff,
  });
  const configured = await versions(APP);
  assert.notEqual(configured[RUN], withMetric[RUN]);
  assert.equal(configured[OTHER_RUN], initial[OTHER_RUN]);

  return configured;
}

async function provePrivacyEvidence(fixture, configured, isolatedApp) {
  const { append, versions, exposures, raw, cutoff, nextCutoff, cwd } = fixture;
  const deleteBefore = new Date(
    (Date.parse(raw.exposure_at) + Date.parse(cutoff)) / 2,
  ).toISOString();
  await append("raw_events", {
    ...raw,
    run_id: RETENTION_RUN,
    type: "activation",
    activation_ts: deleteBefore,
    server_received_at: deleteBefore,
    ingest_ts: nextCutoff,
  });
  assert.equal((await fixture.activations()).length, 1);
  assert.deepEqual(
    (await fixture.ratioValues()).map((row) => row.num_value),
    [1],
  );
  const beforeSuppression = await versions(APP);
  const retained = await exposures(APP);
  assert.ok(retained.length > 0);
  await append("entity_deletions", {
    app_id: APP,
    id_type: "user",
    targeting_key_hash: ENTITY,
    entity_family_hash: ENTITY,
    delete_before_ts: deleteBefore,
    requested_at: cutoff,
  });
  const suppressed = await versions(APP);
  assert.notEqual(
    suppressed[RUN],
    configured[RUN],
    "suppression changes evidence before physical deletion",
  );
  assert.equal(
    suppressed[OTHER_RUN],
    configured[OTHER_RUN],
    "an unrelated Entity leaves the sibling Run current",
  );
  assert.deepEqual(
    (await fixture.ratioValues()).map((row) => row.num_value),
    [0],
  );
  assert.notEqual(
    suppressed[RATIO_RUN],
    beforeSuppression[RATIO_RUN],
    "removing a Ratio operand changes evidence with the Exposure retained",
  );
  assert.deepEqual(await fixture.activations(), []);
  assert.notEqual(
    suppressed[RETENTION_RUN],
    beforeSuppression[RETENTION_RUN],
    "suppressing only an Activation changes the gated Run's evidence",
  );
  const entityExposures = async () =>
    (await exposures(APP)).filter((row) => row.targeting_key_hash === ENTITY);
  assert.deepEqual(await entityExposures(), [], "suppressed Entity does not contribute to Results");
  await append("raw_events", {
    ...raw,
    dedup_key: "attention-queued-after-suppression",
    ingest_ts: nextCutoff,
  });
  assert.deepEqual(await entityExposures(), [], "late append cannot bypass Entity suppression");

  await output(
    "tb",
    [
      "--no-version-warning",
      "datasource",
      "delete",
      "raw_events",
      "--yes",
      "--wait",
      "--sql-condition",
      `app_id = '${APP}' AND run_id = '${RUN}' AND targeting_key_hash = '${ENTITY}'`,
    ],
    cwd,
  );
  assert.equal(
    (await versions(APP))[RUN],
    suppressed[RUN],
    "removing suppressed facts leaves this ungated Run’s canonical evidence unchanged",
  );
  assert.deepEqual(await entityExposures(), []);

  const receipt = new Date((Date.parse(cutoff) + Date.parse(nextCutoff)) / 2).toISOString();
  await append("raw_events", {
    ...raw,
    dedup_key: "attention-post-suppression-receipt",
    server_received_at: receipt,
    ingest_ts: receipt,
  });
  assert.equal((await entityExposures()).length, 1);
  const beforeReset = await versions(APP);
  assert.notEqual(
    beforeReset[RUN],
    suppressed[RUN],
    "a qualifying receipt behind the watermark rebuilds the suppressed family's evidence",
  );
  await append("app_identity_generation_tombstones", {
    app_id: APP,
    targeting_key_version: "app-v1",
    reset_id: "attention-reset",
    created_at: nextCutoff,
  });
  const afterReset = await versions(APP);
  assert.notEqual(afterReset[RUN], beforeReset[RUN]);
  assert.equal(
    afterReset[OTHER_RUN],
    beforeReset[OTHER_RUN],
    "retiring a generation leaves other generations current",
  );
  const newEntity = `app-v1:${"2".repeat(64)}`;
  await append("raw_events", {
    ...raw,
    dedup_key: "attention-queued-after-reset",
    ingest_ts: nextCutoff,
    targeting_key_hash: newEntity,
    entity_family_hash: newEntity,
  });
  assert.deepEqual(
    await exposures(APP),
    [],
    "older identity-generation writes remain invisible after reset",
  );
  assert.deepEqual(
    await versions(OTHER),
    isolatedApp,
    "App privacy changes leave identical Run references in other Apps untouched",
  );
  assert.equal((await exposures(OTHER)).length, 1);
}
