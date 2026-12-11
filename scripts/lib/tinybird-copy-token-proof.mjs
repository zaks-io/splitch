import { resolveLocalBuildWorkspace } from "./tinybird-local-workspace.mjs";
import { output, registerRedactedSecrets } from "./tinybird-process.mjs";

const COPY_TOKEN = "deduped_exposures_copy";
// Any deployed token with no grant on a Copy Pipe: the control that proves
// Tinybird Local enforces scopes, so an accepted start below means something.
const UNRELATED_TOKEN = "raw_events_ingest";
const SNAPSHOT_COPY = "cp_deduped_exposures";
const OTHER_COPY = "populate_metric_event_delivery_state";
const JOB_POLL_MS = 500;
const JOB_DEADLINE_MS = 60_000;
// Every request is bounded: a stalled Local service must not hold the
// machine-wide lock, which the validator only releases when this returns.
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * The Analysis Worker's `TINYBIRD_SNAPSHOT_COPY_TOKEN` is the deployment-defined
 * `deduped_exposures_copy` token. This makes the Worker's own request with it,
 * the hourly snapshot refresh, and follows the job to completion with the
 * workspace token. It also proves the token's limits: an unrelated token cannot
 * start the snapshot, and this token cannot start the other Copy Pipe.
 * Runs last: the snapshot Copy replaces deduped_exposures.
 */
export async function proveSnapshotCopyToken(projectDir, copyWatermarkTs, fail) {
  const { origin, workspaceToken } = await resolveLocalBuildWorkspace(projectDir, "Copy token");
  const tokens = await deployedTokens(origin, workspaceToken, fail);
  const copyToken = tokens.get(COPY_TOKEN);
  const unrelatedToken = tokens.get(UNRELATED_TOKEN);
  if (!copyToken) fail(`Tinybird Local did not deploy the ${COPY_TOKEN} token`);
  if (!unrelatedToken) fail(`Tinybird Local did not deploy the ${UNRELATED_TOKEN} token`);

  const snapshotParams = { _mode: "replace", copy_watermark_ts: copyWatermarkTs };
  await expectRefused(
    await startCopy(origin, unrelatedToken, SNAPSHOT_COPY, snapshotParams, fail),
    `${SNAPSHOT_COPY}: a token with no grant on the Copy Pipe`,
    fail,
  );
  await expectRefused(
    await startCopy(origin, copyToken, OTHER_COPY, await otherCopyParams(projectDir, fail), fail),
    `${OTHER_COPY}: ${COPY_TOKEN}`,
    fail,
  );

  const started = await startCopy(origin, copyToken, SNAPSHOT_COPY, snapshotParams, fail);
  if (!started.ok) {
    fail(
      `${SNAPSHOT_COPY}: ${COPY_TOKEN} could not start the Copy; Tinybird answered ${started.status}`,
    );
  }
  const jobId = (await started.json().catch(() => null))?.job?.job_id;
  if (typeof jobId !== "string" || !jobId) fail(`${SNAPSHOT_COPY}: Copy start returned no job id`);
  await waitForJob(origin, workspaceToken, jobId, fail);
  console.log(
    `✓ ${COPY_TOKEN}: starts the snapshot Copy to completion and nothing else; an unrelated token is refused`,
  );
}

async function deployedTokens(origin, workspaceToken, fail) {
  const body = await fetch(new URL("/v0/tokens", origin), {
    headers: { authorization: `Bearer ${workspaceToken}` },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
    .then(async (response) => {
      if (!response.ok) fail(`Tinybird Local token listing failed with HTTP ${response.status}`);
      return await response.json();
    })
    .catch((cause) => fail(`Tinybird Local token listing did not complete (${cause.name})`));
  const tokens = new Map((body.tokens ?? []).map((token) => [token.name, token.token]));
  registerRedactedSecrets(...tokens.values());
  return tokens;
}

// Real parameters, so a refusal is about the token and not a rejected request.
async function otherCopyParams(projectDir, fail) {
  const raw = await output(
    "tb",
    [
      "--no-version-warning",
      "--output",
      "json",
      "sql",
      `SELECT
        app_id,
        environment_id,
        event_definition_id,
        dedup_key,
        toString(server_received_at) AS server_received_at
      FROM metric_events
      ORDER BY server_received_at, dedup_key
      LIMIT 1`,
    ],
    projectDir,
  );
  const row = JSON.parse(raw).data?.[0];
  if (!row) fail(`metric_events fixtures must hold a row to address ${OTHER_COPY}`);
  return row;
}

// The bound covers the response body too: the signal stays attached to it.
function startCopy(origin, token, pipe, params, fail) {
  const url = new URL(`/v0/pipes/${pipe}/copy`, origin);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  return fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  }).catch((cause) => fail(`${pipe}: Copy start did not complete (${cause.name})`));
}

async function expectRefused(response, subject, fail) {
  await response.body?.cancel();
  if (response.status !== 403) {
    fail(`${subject} must be refused with HTTP 403; got ${response.status}`);
  }
}

async function waitForJob(origin, token, jobId, fail) {
  const deadline = Date.now() + JOB_DEADLINE_MS;
  for (;;) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) fail(`${SNAPSHOT_COPY}: Copy job did not finish within a minute`);
    const status = await fetch(new URL(`/v0/jobs/${encodeURIComponent(jobId)}`, origin), {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(remainingMs),
    })
      .then(async (response) => {
        if (!response.ok) {
          fail(`${SNAPSHOT_COPY}: Copy job lookup failed with HTTP ${response.status}`);
        }
        return (await response.json()).status;
      })
      .catch((cause) => fail(`${SNAPSHOT_COPY}: Copy job lookup did not complete (${cause.name})`));
    if (status === "done") return;
    if (status !== "waiting" && status !== "working") {
      fail(`${SNAPSHOT_COPY}: Copy job ended with status ${status}`);
    }
    await new Promise((resolve) => setTimeout(resolve, JOB_POLL_MS));
  }
}
