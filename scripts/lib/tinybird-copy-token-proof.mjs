import { resolveLocalBuildWorkspace } from "./tinybird-local-workspace.mjs";
import { output } from "./tinybird-process.mjs";

const COPY_TOKEN = "copy_pipes_run";
// Any deployed token with no grant on a Copy Pipe: the control that proves
// Tinybird Local enforces scopes, so an accepted run above means something.
const UNRELATED_TOKEN = "raw_events_ingest";
const SNAPSHOT_COPY = "cp_deduped_exposures";
const STATE_POPULATE_COPY = "populate_metric_event_delivery_state";
const JOB_POLL_MS = 500;
const JOB_DEADLINE_MS = 60_000;

/**
 * `TINYBIRD_COPY_TOKEN` is the deployment-defined `copy_pipes_run` token. This
 * makes the two start requests the Workers make with it: the Analysis snapshot
 * refresh and the Event Ingest state populate. Each job is then followed to
 * completion with the workspace token, because Tinybird refuses `/v0/jobs` reads
 * to a resource-scoped token. Runs last: the snapshot Copy replaces
 * deduped_exposures.
 */
export async function proveCopyTokenRunsCopyPipes(projectDir, copyWatermarkTs, fail) {
  const { origin, workspaceToken } = await resolveLocalBuildWorkspace(projectDir, "Copy token");
  const tokens = await deployedTokens(origin, workspaceToken, fail);
  const copyToken = tokens.get(COPY_TOKEN);
  const unrelatedToken = tokens.get(UNRELATED_TOKEN);
  if (!copyToken) fail(`Tinybird Local did not deploy the ${COPY_TOKEN} token`);
  if (!unrelatedToken) fail(`Tinybird Local did not deploy the ${UNRELATED_TOKEN} token`);

  const runs = [
    {
      pipe: SNAPSHOT_COPY,
      params: { _mode: "replace", copy_watermark_ts: copyWatermarkTs },
    },
    { pipe: STATE_POPULATE_COPY, params: await populateParams(projectDir, fail) },
  ];
  for (const { pipe, params } of runs) {
    const refused = await startCopy(origin, unrelatedToken, pipe, params);
    if (refused.status !== 403) {
      fail(
        `${pipe}: a token with no grant on the Copy Pipe must be refused with HTTP 403; got ${refused.status}`,
      );
    }
    const started = await startCopy(origin, copyToken, pipe, params);
    if (!started.ok) {
      fail(`${pipe}: ${COPY_TOKEN} could not start the Copy; Tinybird answered ${started.status}`);
    }
    const jobId = (await started.json()).job?.job_id;
    if (typeof jobId !== "string" || !jobId) fail(`${pipe}: Copy start returned no job id`);
    await waitForJob(origin, workspaceToken, jobId, pipe, fail);
  }
  console.log(
    `✓ ${COPY_TOKEN}: starts both Copy Pipes to completion; an unrelated token is refused`,
  );
}

async function deployedTokens(origin, workspaceToken, fail) {
  const response = await fetch(new URL("/v0/tokens", origin), {
    headers: { authorization: `Bearer ${workspaceToken}` },
  });
  if (!response.ok) fail(`Tinybird Local token listing failed with HTTP ${response.status}`);
  const body = await response.json();
  return new Map((body.tokens ?? []).map((token) => [token.name, token.token]));
}

async function populateParams(projectDir, fail) {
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
  if (!row) fail("metric_events fixtures must hold a row for the state populate Copy");
  return row;
}

function startCopy(origin, token, pipe, params) {
  const url = new URL(`/v0/pipes/${pipe}/copy`, origin);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  return fetch(url, { method: "POST", headers: { authorization: `Bearer ${token}` } });
}

async function waitForJob(origin, token, jobId, pipe, fail) {
  const deadline = Date.now() + JOB_DEADLINE_MS;
  for (;;) {
    const response = await fetch(new URL(`/v0/jobs/${encodeURIComponent(jobId)}`, origin), {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!response.ok) fail(`${pipe}: Copy job lookup failed with HTTP ${response.status}`);
    const { status } = await response.json();
    if (status === "done") return;
    if (status !== "waiting" && status !== "working") {
      fail(`${pipe}: Copy job ended with status ${status}`);
    }
    if (Date.now() > deadline) fail(`${pipe}: Copy job did not finish within a minute`);
    await new Promise((resolve) => setTimeout(resolve, JOB_POLL_MS));
  }
}
