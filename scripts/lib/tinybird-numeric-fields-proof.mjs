import { resolveLocalBuildWorkspace } from "./tinybird-local-workspace.mjs";
import { output, registerRedactedSecrets } from "./tinybird-process.mjs";

const INGEST_TOKEN = "raw_events_ingest";

/**
 * Proves that Tinybird's /v0/events NDJSON API ingests explicit Map(String, Float64)
 * `numeric_fields` directly into `metric_events`, materializes them into
 * `deduped_metric_events_state.numeric_fields_state`, and preserves an explicit
 * empty `{}` map without falling back to `fields` JSON parsing.
 */
export async function proveNumericFieldsEventsIngest(projectDir, shiftMs, fail) {
  const { origin, workspaceToken } = await resolveLocalBuildWorkspace(projectDir, "numeric_fields");
  const ingestToken = await deployedIngestToken(origin, workspaceToken, fail);
  const receivedAt = formatTs(shiftMs(Date.parse("2026-07-02T10:00:00Z")));
  const ingestTs = `${receivedAt}001`;
  const sharedFields = JSON.stringify({
    non_num: "only_text",
    flag: true,
    delta: -3.5,
    zero_val: 0,
    revenue_usd: 12.25,
    json_number: 42,
    nested: { amount: 99 },
  });
  const rows = [
    {
      dedup_key: "events-api-numeric-direct",
      event_id: "events-api-numeric-direct",
      app_id: "app_numeric_events_api",
      environment_id: "env_prod",
      event_definition_id: "event_definition_num_api",
      event_definition_version_id: "event_definition_num_api_v1",
      event_name: "numeric_api_probe",
      id_type: "user",
      targeting_key_hash: "app-v2:num-direct",
      entity_family_hash: "app-v2:num-direct",
      fields: sharedFields,
      numeric_fields: { delta: -3.5, zero_val: 0, revenue_usd: 12.25, json_number: 42 },
      dimensions: "{}",
      server_received_at: receivedAt,
      ingest_ts: ingestTs,
    },
    {
      dedup_key: "events-api-numeric-legacy",
      event_id: "events-api-numeric-legacy",
      app_id: "app_numeric_events_api",
      environment_id: "env_prod",
      event_definition_id: "event_definition_num_api",
      event_definition_version_id: "event_definition_num_api_v1",
      event_name: "numeric_api_probe",
      id_type: "user",
      targeting_key_hash: "app-v2:num-legacy",
      entity_family_hash: "app-v2:num-legacy",
      fields: sharedFields,
      dimensions: "{}",
      server_received_at: receivedAt,
      ingest_ts: ingestTs,
    },
    {
      dedup_key: "events-api-numeric-empty",
      event_id: "events-api-numeric-empty",
      app_id: "app_numeric_events_api",
      environment_id: "env_prod",
      event_definition_id: "event_definition_num_api",
      event_definition_version_id: "event_definition_num_api_v1",
      event_name: "numeric_api_probe",
      id_type: "user",
      targeting_key_hash: "app-v2:num-empty",
      entity_family_hash: "app-v2:num-empty",
      // Include a top-level numeric key in fields while explicitly passing `{}` so
      // this proof distinguishes explicit map preservation from ClickHouse DEFAULT.
      fields: JSON.stringify({ non_num: "only_text", flag: true, sentinel_in_fields: 99 }),
      numeric_fields: {},
      dimensions: "{}",
      server_received_at: receivedAt,
      ingest_ts: ingestTs,
    },
  ];
  await postEvents(origin, ingestToken, rows, fail);
  await assertStoredNumericFields(projectDir, fail);
  console.log(
    "✓ metric_events: /v0/events ingests explicit Map(String, Float64) numeric_fields with exact parity to rolling-deploy DEFAULT",
  );
}

async function deployedIngestToken(origin, workspaceToken, fail) {
  const response = await fetch(new URL("/v0/tokens", origin), {
    headers: { authorization: `Bearer ${workspaceToken}` },
  });
  if (!response.ok) fail(`numeric_fields proof failed to list tokens (HTTP ${response.status})`);
  let body;
  try {
    body = await response.json();
  } catch {
    fail("numeric_fields proof token listing returned invalid JSON");
  }
  registerRedactedSecrets(...(body.tokens ?? []).map((entry) => entry.token));
  const token = body.tokens?.find((entry) => entry.name === INGEST_TOKEN)?.token;
  if (!token) fail(`Tinybird Local did not deploy the ${INGEST_TOKEN} token`);
  return token;
}

async function postEvents(origin, token, rows, fail) {
  const url = new URL("/v0/events", origin);
  url.searchParams.set("name", "metric_events");
  url.searchParams.set("wait", "true");
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/x-ndjson",
    },
    body: `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
  });
  const body = await response.json().catch(() => null);
  if (
    response.status !== 200 ||
    body?.successful_rows !== rows.length ||
    body?.quarantined_rows !== 0
  ) {
    fail(
      `metric_events /v0/events numeric_fields ingest failed: status=${response.status} expected=${rows.length} successful=${body?.successful_rows ?? "unknown"} quarantined=${body?.quarantined_rows ?? "unknown"}`,
    );
  }
}

async function assertStoredNumericFields(cwd, fail) {
  const raw = await output(
    "tb",
    [
      "--no-version-warning",
      "--output",
      "json",
      "sql",
      `SELECT
        dedup_key,
        targeting_key_version,
        argMinMerge(numeric_fields_state) AS numeric_fields
      FROM deduped_metric_events_state
      WHERE app_id = 'app_numeric_events_api'
      GROUP BY dedup_key, targeting_key_version
      ORDER BY dedup_key`,
    ],
    cwd,
  );
  let rows;
  try {
    rows = JSON.parse(raw).data ?? [];
  } catch {
    fail("metric_events numeric_fields SQL query returned invalid JSON");
  }
  const direct = rows.find((row) => row.dedup_key === "events-api-numeric-direct");
  const legacy = rows.find((row) => row.dedup_key === "events-api-numeric-legacy");
  const empty = rows.find((row) => row.dedup_key === "events-api-numeric-empty");
  const expected = { delta: -3.5, json_number: 42, revenue_usd: 12.25, zero_val: 0 };
  for (const [label, row] of [
    ["direct", direct],
    ["legacy DEFAULT", legacy],
  ]) {
    if (
      row?.targeting_key_version !== "app-v2" ||
      JSON.stringify(sortedEntries(row?.numeric_fields)) !== JSON.stringify(sortedEntries(expected))
    ) {
      fail(`${label} numeric_fields row did not match expected map: ${JSON.stringify(row)}`);
    }
  }
  if (
    empty?.targeting_key_version !== "app-v2" ||
    Object.keys(empty?.numeric_fields ?? {}).length !== 0
  ) {
    fail(
      `explicit empty numeric_fields map must remain empty without DEFAULT fallback: ${JSON.stringify(empty)}`,
    );
  }
}

function sortedEntries(record) {
  return Object.entries(record ?? {}).sort(([a], [b]) => a.localeCompare(b));
}

function formatTs(ms) {
  const iso = new Date(ms).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 23)}`;
}
