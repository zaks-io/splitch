import { resolveLocalBuildWorkspace } from "./tinybird-local-workspace.mjs";
import { output, run } from "./tinybird-process.mjs";

/**
 * Fixture state for app_ttl_activation: snapshot has day-1 first_ingest_ts /
 * first_exposure_ts and a sticky activation_ingest_ts; raw retains only a
 * non-qualifying day-10 repeat. A COPY_MODE replace must keep min(previous, raw)
 * clocks and first-exposure membership so the Entity (and Activation) survive.
 *
 * Also proves Variant quarantine is sticky across TTL: previous control + raw
 * treatment (tk_straddle) and previous __multiple__ + surviving raw treatment
 * (tk_conflict) both remain __multiple__ after replace.
 */
export async function proveStickyCopyClocksAfterExpiry(cwd, shiftMs, fail) {
  const workspace = await resolveLocalBuildWorkspace(cwd, "snapshot tail");
  await assertReentryTail(workspace, 1, fail);
  const before = await queryDedupedTtlEntity(cwd, fail);
  const earlyIngestMs = shiftMs(Date.parse("2026-07-01T00:00:00Z"));
  const earlyExposureMs = shiftMs(Date.parse("2026-07-01T00:00:00Z"));
  const activationIngestMs = shiftMs(Date.parse("2026-07-05T00:00:00Z"));
  if (
    before?.first_ingest_ts_ms !== earlyIngestMs ||
    before?.first_exposure_ts_ms !== earlyExposureMs ||
    before?.first_server_received_at_ms !== 0 ||
    before?.activation_ingest_ts_ms !== activationIngestMs
  ) {
    fail(
      "deduped_exposures TTL fixture must start with sticky day-1 clocks and epoch receipt sentinel before Copy replace",
    );
  }

  const beforeVariants = await queryVariantEvidence(cwd, fail);
  if (beforeVariants.tk_straddle !== "control") {
    fail(
      `tk_straddle must start as control in the previous snapshot; got ${beforeVariants.tk_straddle}`,
    );
  }
  if (beforeVariants.tk_conflict !== "__multiple__") {
    fail(`tk_conflict must start as __multiple__; got ${beforeVariants.tk_conflict}`);
  }

  // Fixture clocks are shifted by stageTinybirdProject; the Copy watermark must
  // shift with them or surviving raw Variants fall outside the window and
  // previous_only membership would keep the pre-quarantine arm.
  const copyWatermark = formatCopyWatermark(shiftMs(Date.parse("2026-07-12T00:00:00Z")));
  await run(
    "tb",
    [
      "--no-version-warning",
      "copy",
      "run",
      "cp_deduped_exposures",
      "--wait",
      "--mode",
      "replace",
      "--param",
      `copy_watermark_ts=${copyWatermark}`,
    ],
    cwd,
  );

  await assertReentryTail(workspace, 0, fail);
  const after = await queryDedupedTtlEntity(cwd, fail);
  if (
    after?.targeting_key_hash !== "tk_ttl_repeat" ||
    after.targeting_key_version !== "tk_ttl_repeat" ||
    after.first_ingest_ts_ms !== earlyIngestMs ||
    after?.first_exposure_ts_ms !== earlyExposureMs ||
    after?.first_server_received_at_ms !== 0 ||
    after?.activation_ingest_ts_ms !== activationIngestMs
  ) {
    fail(
      `Copy replace after raw TTL must keep sticky clocks and preserve legacy epoch receipt sentinel; got first_ingest_ts_ms=${after?.first_ingest_ts_ms}, first_exposure_ts_ms=${after?.first_exposure_ts_ms}, first_server_received_at_ms=${after?.first_server_received_at_ms}, activation_ingest_ts_ms=${after?.activation_ingest_ts_ms}`,
    );
  }

  const afterVariants = await queryVariantEvidence(cwd, fail);
  if (afterVariants.tk_straddle !== "__multiple__") {
    fail(
      `Copy replace must quarantine previous/raw Variant disagreement as __multiple__; got ${afterVariants.tk_straddle}`,
    );
  }
  if (afterVariants.tk_conflict !== "__multiple__") {
    fail(
      `Copy replace must keep previous __multiple__ sticky when a single raw Variant survives; got ${afterVariants.tk_conflict}`,
    );
  }

  await assertActivationClock(cwd, fail, {
    appId: "app_epoch_activation",
    runId: "run_epoch_activation",
    entityFamilyHash: "v1:cccc-legacy",
    expectedTargetingKeyHash: "v1:cccc-legacy",
    expectedActivationMs: shiftMs(Date.parse("2026-07-02T06:00:00Z")),
    label: "cross-epoch Activation eligibility via entity_family_hash",
  });
  await assertActivationClock(cwd, fail, {
    appId: "app_epoch_deleted_activation",
    runId: "run_epoch_del",
    entityFamilyHash: "v1:dddd-del",
    expectedTargetingKeyHash: "app-v2:dddd-reentered",
    expectedCutoffMs: shiftMs(Date.parse("2026-07-02T03:00:00Z")),
    expectedActivationMs: shiftMs(Date.parse("2026-07-02T05:00:00Z")),
    label: "post-deletion Activation eligibility without pre-deletion backdating",
  });
  await assertActivationClock(cwd, fail, {
    appId: "app_epoch_stale_copy",
    runId: "run_epoch_stale",
    entityFamilyHash: "v1:eeee-stale",
    expectedTargetingKeyHash: "v1:eeee-legacy",
    expectedActivationMs: shiftMs(Date.parse("2026-07-02T02:00:00Z")),
    label: "earlier cross-epoch raw pair improving a later persisted Copy clock",
  });
  await assertActivationClock(cwd, fail, {
    appId: "app_alias_tie",
    runId: "run_tie",
    entityFamilyHash: "v1:tie",
    expectedTargetingKeyHash: "app-v2:tie",
    expectedActivationMs: 0,
    label: "the smallest representative alias at a tied encounter time",
  });
  await assertDeletedSnapshotsDropped(cwd, fail);

  console.log(
    "✓ cp_deduped_exposures: Copy replace after raw TTL keeps sticky clocks, Variant quarantine, deletion cutoffs, and cross-epoch Activation eligibility",
  );
  return copyWatermark;
}

async function queryDedupedTtlEntity(cwd, fail) {
  const raw = await output(
    "tb",
    [
      "--no-version-warning",
      "--output",
      "json",
      "sql",
      `SELECT
        targeting_key_hash,
        targeting_key_version,
        toUnixTimestamp64Milli(first_ingest_ts) AS first_ingest_ts_ms,
        toUnixTimestamp64Milli(first_exposure_ts) AS first_exposure_ts_ms,
        toUnixTimestamp64Milli(first_server_received_at) AS first_server_received_at_ms,
        toUnixTimestamp64Milli(activation_ingest_ts) AS activation_ingest_ts_ms
      FROM deduped_exposures
      WHERE app_id = 'app_ttl_activation'
        AND run_id = 'run_ttl'
        AND entity_family_hash = 'tk_ttl_repeat'
      LIMIT 1`,
    ],
    cwd,
  );
  try {
    return JSON.parse(raw).data?.[0] ?? null;
  } catch {
    fail("deduped_exposures TTL sticky-clock query returned invalid JSON");
  }
}

async function queryVariantEvidence(cwd, fail) {
  const raw = await output(
    "tb",
    [
      "--no-version-warning",
      "--output",
      "json",
      "sql",
      `SELECT targeting_key_hash, variant
      FROM deduped_exposures
      WHERE app_id = 'app_1'
        AND run_id = 'run_1'
        AND targeting_key_hash IN ('tk_straddle', 'tk_conflict')`,
    ],
    cwd,
  );
  try {
    const rows = JSON.parse(raw).data ?? [];
    return Object.fromEntries(rows.map((row) => [row.targeting_key_hash, row.variant]));
  } catch {
    fail("deduped_exposures Variant quarantine query returned invalid JSON");
  }
}

async function assertActivationClock(cwd, fail, spec) {
  const row = await queryEntityActivationClock(cwd, fail, spec);
  if (
    row?.targeting_key_hash !== spec.expectedTargetingKeyHash ||
    row?.activation_ingest_ts_ms !== spec.expectedActivationMs ||
    (spec.expectedCutoffMs !== undefined &&
      row.applied_delete_before_ts_ms !== spec.expectedCutoffMs)
  ) {
    fail(
      `Copy replace must preserve ${spec.label}; got targeting_key_hash=${row?.targeting_key_hash}, activation_ingest_ts_ms=${row?.activation_ingest_ts_ms}`,
    );
  }
}

async function queryEntityActivationClock(cwd, fail, { appId, runId, entityFamilyHash }) {
  const raw = await output(
    "tb",
    [
      "--no-version-warning",
      "--output",
      "json",
      "sql",
      `SELECT
        targeting_key_hash,
        toUnixTimestamp64Milli(applied_delete_before_ts) AS applied_delete_before_ts_ms,
        toUnixTimestamp64Milli(activation_ingest_ts) AS activation_ingest_ts_ms
      FROM deduped_exposures
      WHERE app_id = '${appId}'
        AND run_id = '${runId}'
        AND entity_family_hash = '${entityFamilyHash}'
      LIMIT 1`,
    ],
    cwd,
  );
  try {
    return JSON.parse(raw).data?.[0] ?? null;
  } catch {
    fail(`deduped_exposures Activation query for ${appId} returned invalid JSON`);
  }
}

async function assertDeletedSnapshotsDropped(cwd, fail) {
  const cases = [
    {
      appId: "app_skewed_del_exposure",
      runId: "run_skew_del",
      entityFamilyHash: "v1:ffff-skew",
      label: "legacy snapshot with future encounter and delayed insert",
    },
    {
      appId: "app_delayed_del_exposure",
      runId: "run_delay_del",
      entityFamilyHash: "v1:gggg-delay",
      label: "snapshot built under an older Entity cutoff",
    },
    {
      appId: "app_skewed_delayed_del_exposure",
      runId: "run_skew_delay_del",
      entityFamilyHash: "v1:hhhh-both",
      label:
        "first_server_received_at <= delete_before_ts with both skewed first_exposure_ts and delayed first_ingest_ts",
    },
  ];
  for (const deleted of cases) {
    const count = await queryEntityRowCount(cwd, fail, deleted);
    if (count !== 0) {
      fail(`Copy replace must drop deleted Exposure (${deleted.label}); got row_count=${count}`);
    }
  }
}

async function queryEntityRowCount(cwd, fail, { appId, runId, entityFamilyHash }) {
  const raw = await output(
    "tb",
    [
      "--no-version-warning",
      "--output",
      "json",
      "sql",
      `SELECT count() AS row_count
      FROM deduped_exposures
      WHERE app_id = '${appId}'
        AND run_id = '${runId}'
        AND entity_family_hash = '${entityFamilyHash}'`,
    ],
    cwd,
  );
  try {
    return JSON.parse(raw).data?.[0]?.row_count ?? null;
  } catch {
    fail(`deduped_exposures count query for ${appId} returned invalid JSON`);
  }
}

function formatCopyWatermark(ms) {
  const iso = new Date(ms).toISOString();
  // Tinybird DateTime64 params use "YYYY-MM-DD HH:mm:ss.SSS".
  return `${iso.slice(0, 10)} ${iso.slice(11, 23)}`;
}

// The serving UNION removes duplicates, so inspect the tail itself to prove
// the post-cutoff receipt stops being read once its replacement snapshot exists.
async function assertReentryTail({ origin, workspaceToken }, expectedCount, fail) {
  const url = new URL("/v0/sql", origin);
  url.search = new URLSearchParams({
    pipeline: "serve_deduped_exposures",
    q: "SELECT count() AS rows FROM tail_layer FORMAT JSON",
    app_id: "app_epoch_deleted_activation",
    environment_id: "env_prod",
    experiment_id: "exp_epoch_del",
    run_id: "run_epoch_del",
  }).toString();
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${workspaceToken}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) fail(`snapshot tail lookup failed with HTTP ${response.status}`);
  const count = (await response.json()).data?.[0]?.rows;
  if (count !== expectedCount)
    fail(`expected ${expectedCount} families in the reentry tail, got ${count}`);
}
