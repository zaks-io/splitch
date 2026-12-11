import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveLocalBuildWorkspace } from "./tinybird-local-workspace.mjs";
import { output } from "./tinybird-process.mjs";

const APP_ID = "app_entity_delete_proof";

/**
 * Proves two live privacy invariants against Tinybird Local:
 * 1. Physical deletion on `deduped_exposures` uses `first_server_received_at`
 *    (epoch means the legacy receipt is unknown and must be purged),
 *    matching the read filter for skewed pre-cutoff, delayed post-cutoff, and
 *    legacy epoch rows.
 * 2. When an expired legacy snapshot receives a post-cutoff repeat before
 *    suppression arrives, preserving the epoch sentinel ensures late
 *    suppression still hides the pre-cutoff membership from reads and export.
 */
export async function proveEntityDeletePredicates(projectDir, shiftMs, fail) {
  const { origin, workspaceToken } = await resolveLocalBuildWorkspace(projectDir, "entity_delete");
  await proveSnapshotMigration(projectDir, shiftMs, fail);
  await provePhysicalDedupedExposureDelete(projectDir, origin, workspaceToken, shiftMs, fail);
  await proveExpiredLegacySuppressionAfterRepeat(origin, workspaceToken, shiftMs, fail);
  console.log(
    "✓ deduped_exposures: physical delete predicate and expired-legacy repeat suppression match read filters",
  );
}

async function proveSnapshotMigration(projectDir, shiftMs, fail) {
  const file = join(projectDir, "infra/tinybird/datasources/deduped_exposures.datasource");
  const migration = readFileSync(file, "utf8").split("FORWARD_QUERY >")[1].trim();
  const receipt = shiftMs(Date.parse("2026-07-02T04:00:00Z"));
  const cutoff = shiftMs(Date.parse("2026-07-02T03:00:00Z"));
  // Exercise the deployed SQL against the pre-receipt, receipt-only and current schemas.
  for (const [columns, expectedReceipt, expectedCutoff] of [
    ["* EXCEPT (first_server_received_at, applied_delete_before_ts)", 0, 0],
    ["* EXCEPT applied_delete_before_ts", receipt, 0],
    ["*", receipt, cutoff],
  ]) {
    const prior = `SELECT ${columns} FROM deduped_exposures WHERE app_id = 'app_epoch_deleted_activation'`;
    const rows = await querySql(
      projectDir,
      `SELECT
        toUnixTimestamp64Milli(first_server_received_at) AS receipt,
        toUnixTimestamp64Milli(applied_delete_before_ts) AS cutoff,
        toTypeName(first_server_received_at) AS receipt_type,
        toTypeName(applied_delete_before_ts) AS cutoff_type
      FROM (${migration} FROM (${prior}))`,
      fail,
    );
    if (
      rows.length !== 1 ||
      rows[0].receipt !== expectedReceipt ||
      rows[0].cutoff !== expectedCutoff ||
      rows[0].receipt_type !== "DateTime64(3)" ||
      rows[0].cutoff_type !== "DateTime64(3)"
    ) {
      fail("Exposure snapshot migration must preserve receipt and deletion clock types and values");
    }
  }
}

async function provePhysicalDedupedExposureDelete(projectDir, origin, token, shiftMs, fail) {
  const t1200 = formatTs(shiftMs(Date.parse("2026-07-02T12:00:00Z")));
  const t1203 = formatTs(shiftMs(Date.parse("2026-07-02T12:03:00Z")));
  const t1204 = formatTs(shiftMs(Date.parse("2026-07-02T12:04:00Z")));
  const t1205 = formatTs(shiftMs(Date.parse("2026-07-02T12:05:00Z")));
  const cutoffIso = new Date(shiftMs(Date.parse("2026-07-02T12:02:00Z"))).toISOString();
  const rows = [
    snapshotRow("v1:del-skew-before", t1204, t1200, t1203, t1205),
    snapshotRow("v1:del-delay-after", t1200, t1205, t1205, t1205),
    snapshotRow("v1:del-legacy-exp", t1200, undefined, t1203, t1205),
    snapshotRow("v1:del-legacy-ing", t1204, undefined, t1200, t1205),
    snapshotRow("v1:del-legacy-after", t1204, undefined, t1205, t1205),
  ];
  await appendRows(origin, token, "deduped_exposures", rows, fail);
  const cutoff = `parseDateTime64BestEffort('${cutoffIso}')`;
  const condition = [
    `app_id = '${APP_ID}'`,
    "id_type = 'user'",
    `first_server_received_at <= ${cutoff}`,
  ].join(" AND ");
  await runDeleteJob(origin, token, "deduped_exposures", condition, fail);
  const remaining = await querySql(
    projectDir,
    `SELECT entity_family_hash FROM deduped_exposures WHERE app_id = '${APP_ID}' ORDER BY entity_family_hash`,
    fail,
  );
  const actual = remaining.map((row) => row.entity_family_hash);
  const expected = ["v1:del-delay-after"];
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    fail(
      `deduped_exposures physical delete left unexpected rows: expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`,
    );
  }
}

async function proveExpiredLegacySuppressionAfterRepeat(origin, token, shiftMs, fail) {
  const cutoff = formatTs(shiftMs(Date.parse("2026-07-05T00:00:00Z")));
  const requestedAt = formatTs(shiftMs(Date.parse("2026-07-12T01:00:00Z")));
  await appendRows(
    origin,
    token,
    "entity_deletions",
    [
      {
        app_id: "app_ttl_activation",
        id_type: "user",
        targeting_key_hash: "tk_ttl_repeat",
        entity_family_hash: "tk_ttl_repeat",
        delete_before_ts: cutoff,
        requested_at: requestedAt,
      },
    ],
    fail,
  );
  const served = await readPipe(
    origin,
    token,
    "analysis_deduped_exposures",
    {
      app_id: "app_ttl_activation",
      environment_id: "env_prod",
      experiment_id: "exp_ttl",
      run_id: "run_ttl",
    },
    fail,
  );
  if (served.some((row) => row.targeting_key_hash === "tk_ttl_repeat")) {
    fail(
      `expired legacy snapshot survived suppression in analysis_deduped_exposures: ${JSON.stringify(served)}`,
    );
  }
  const exported = await readPipe(
    origin,
    token,
    "entity_privacy_records",
    {
      app_id: "app_ttl_activation",
      id_type: "user",
      entity_family_hash: "tk_ttl_repeat",
      limit: "100",
    },
    fail,
  );
  if (exported.some((row) => row.store === "deduped_exposures")) {
    fail(
      `expired legacy snapshot survived suppression in entity_privacy_records: ${JSON.stringify(exported)}`,
    );
  }
}

function snapshotRow(hash, firstExposureTs, firstServerReceivedAt, firstIngestTs, snapshotTs) {
  return {
    app_id: APP_ID,
    environment_id: "env_prod",
    experiment_id: "exp_del",
    run_id: "run_del",
    id_type: "user",
    targeting_key_hash: hash,
    entity_family_hash: hash,
    variant: "control",
    first_exposure_ts: firstExposureTs,
    ...(firstServerReceivedAt !== undefined
      ? { first_server_received_at: firstServerReceivedAt }
      : {}),
    first_ingest_ts: firstIngestTs,
    snapshot_ts: snapshotTs,
    watermark_ts: snapshotTs,
  };
}

async function appendRows(origin, token, datasource, rows, fail) {
  const url = new URL("/v0/events", origin);
  url.searchParams.set("name", datasource);
  url.searchParams.set("wait", "true");
  const response = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/x-ndjson" },
    body: `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
  });
  const body = await response.json().catch(() => null);
  if (
    response.status !== 200 ||
    body?.successful_rows !== rows.length ||
    body?.quarantined_rows !== 0
  ) {
    fail(`append to ${datasource} failed: status=${response.status} body=${JSON.stringify(body)}`);
  }
}

async function runDeleteJob(origin, token, datasource, condition, fail) {
  const response = await fetch(new URL(`/v0/datasources/${datasource}/delete`, origin), {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: new URLSearchParams({ delete_condition: condition }),
  });
  const initial = await response.json().catch(() => null);
  if (!response.ok || !initial) {
    fail(
      `delete job on ${datasource} failed: status=${response.status} body=${JSON.stringify(initial)}`,
    );
  }
  await waitForDeleteJob(origin, token, initial, fail);
}

async function waitForDeleteJob(origin, token, initial, fail) {
  if (initial.status === "done") return;
  const pollPath = initial.job_id
    ? `/v0/jobs/${encodeURIComponent(initial.job_id)}`
    : initial.job_url
      ? new URL(initial.job_url, origin).pathname
      : null;
  if (!pollPath)
    fail(`delete job did not finish or return job_id/job_url: ${JSON.stringify(initial)}`);
  const pollUrl = new URL(pollPath, origin);
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const response = await fetch(pollUrl, { headers: { authorization: `Bearer ${token}` } });
    const body = await response.json().catch(() => null);
    if (body?.status === "done") return;
    if (["error", "failed"].includes(body?.status)) {
      fail(`delete job failed: ${JSON.stringify(body)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  fail("delete job timed out waiting for completion");
}

async function readPipe(origin, token, pipe, params, fail) {
  const url = new URL(`/v0/pipes/${pipe}.json`, origin);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const response = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  const body = await response.json().catch(() => null);
  if (!response.ok || !Array.isArray(body?.data)) {
    fail(`pipe ${pipe} read failed: status=${response.status} body=${JSON.stringify(body)}`);
  }
  return body.data;
}

async function querySql(cwd, sql, fail) {
  const raw = await output("tb", ["--no-version-warning", "--output", "json", "sql", sql], cwd);
  try {
    return JSON.parse(raw).data ?? [];
  } catch {
    fail(`SQL query returned invalid JSON: ${sql}`);
  }
}

function formatTs(ms) {
  const iso = new Date(ms).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 23)}`;
}
