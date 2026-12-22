#!/usr/bin/env node

import { createPrivateKey, createPublicKey, createSign, generateKeyPairSync } from "node:crypto";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { LOCAL_E2E_ANALYSIS_INPUTS } from "./local-e2e-analysis-inputs.mjs";
import { LOCAL_E2E_SETTINGS_APPS } from "./local-e2e-app-settings-fixture.mjs";
import { LOCAL_E2E_OVERVIEW_STATES } from "./local-e2e-overview-fixture.mjs";

const origin = "http://127.0.0.1:18788";
const audience = "http://127.0.0.1:18790";
const keyId = "local-e2e-analysis";
const readToken = "local-e2e-tinybird-read-token";
export function createAnalysisSourceServer(runId = "local-e2e", options = {}) {
  const fullFleet =
    (options.mode ?? (process.env.SPLITCH_LOCAL_DEV_FLEET === "true" ? "full" : "standalone")) ===
    "full";
  const privateKey = fullFleet
    ? createPrivateKey({ key: JSON.parse(process.env.ACCESS_TOKEN_SECRET), format: "jwk" })
    : generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  const context = {
    runId,
    privateKey,
    origin,
    audience,
    issuer: fullFleet ? "http://localhost:8791" : (options.origin ?? origin),
    principal: { sub: "user_local_member_e2e", scopes: ["app:app_checkout_e2e:member"] },
    cleanedEnvironments: new Set(),
    suppressedEnvironments: new Set(),
    suppressedApps: new Set(),
    cleanedApps: new Set(),
    overviewEvidenceUnavailable: false,
    ...options,
  };
  context.publicJwk = {
    ...createPublicKey(privateKey).export({ format: "jwk" }),
    alg: "RS256",
    kid: keyId,
    use: "sig",
  };
  const server = createServer((request, response) => {
    handleRequest(request, response, context).catch(() => {
      // Request bodies and native errors can contain credentials; never echo them.
      if (!response.headersSent)
        json(response, 500, { error: "invalid local fixture request" }, runId);
      else response.destroy();
    });
  });
  server.fixture = {
    privateKey,
    accessToken: () => analysisAccessToken(context),
    cleanedEnvironments: context.cleanedEnvironments,
  };
  return server;
}

async function handleRequest(request, response, context) {
  const { runId } = context;
  const url = new URL(request.url ?? "/", context.origin);
  if (serveOverviewEvidenceControl(request.method, response, url, context)) return;
  if (servePublicRoute(url.pathname, response, context)) return;
  if (await serveCleanupRoute(request, response, url, context)) return;
  if (request.headers.authorization !== `Bearer ${readToken}`) {
    json(response, 401, { error: "unauthorized" }, runId);
    return;
  }
  if (request.method === "POST" && url.pathname === "/v0/events") {
    json(response, 200, { successful_rows: 1, quarantined_rows: 0 }, runId);
    return;
  }
  const pipeName = url.pathname.match(/^\/v0\/pipes\/([^/]+)\.json$/)?.[1];
  if (!pipeName) {
    response.writeHead(404).end("not found");
    return;
  }
  const params = await requestParams(request, url);
  if (pipeName === "analysis_run_attention_evidence") {
    serveRunAttentionEvidence(response, params, context);
    return;
  }
  json(response, 200, { data: pipeRows(pipeName, params) }, runId);
}

function serveOverviewEvidenceControl(method, response, url, context) {
  if (method !== "PUT" || url.pathname !== "/fixtures/overview-evidence") return false;
  const unavailable = url.searchParams.get("unavailable");
  if (unavailable !== "true" && unavailable !== "false") {
    json(response, 400, { error: "unavailable must be true or false" }, context.runId);
  } else {
    context.overviewEvidenceUnavailable = unavailable === "true";
    json(response, 200, { ok: true }, context.runId);
  }
  return true;
}

function serveRunAttentionEvidence(response, params, context) {
  const appId = params.get("app_id");
  const runKeys = JSON.parse(params.get("run_keys"));
  const overview = LOCAL_E2E_OVERVIEW_STATES.experimentsUnavailable;
  if (
    context.overviewEvidenceUnavailable &&
    appId === overview.appId &&
    runKeys.some(([environmentId]) => environmentId === overview.environmentId)
  ) {
    json(response, 503, { error: "Overview evidence fixture unavailable" }, context.runId);
    return;
  }
  const requested = new Set(runKeys.map((key) => JSON.stringify(key)));
  const data = LOCAL_E2E_ANALYSIS_INPUTS.filter(
    (fixture) =>
      fixture.appId === appId &&
      requested.has(JSON.stringify([fixture.environmentId, fixture.experimentId, fixture.runId])),
  ).map(({ environmentId, experimentId, runInput, evidenceVersion }) => ({
    app_id: appId,
    environment_id: environmentId,
    experiment_id: experimentId,
    run_id: runInput.run_id,
    config_hash: runInput.config_hash,
    analysis_version: runInput.analysis_version,
    data_watermark: runInput.data_watermark,
    evidence_version: evidenceVersion,
  }));
  json(response, 200, { data }, context.runId);
}

function servePublicRoute(pathname, response, context) {
  const { runId, publicJwk } = context;
  if (pathname === "/health") {
    json(response, 200, { ok: true, service: "local-e2e-analysis-source" }, runId);
    return true;
  }
  if (pathname === "/.well-known/jwks.json") {
    json(response, 200, { keys: [publicJwk] }, runId);
    return true;
  }
  if (pathname === "/token") {
    json(response, 200, { accessToken: analysisAccessToken(context) }, runId);
    return true;
  }
  return false;
}

// Model only the external Tinybird async deletion protocol; Analysis still owns
// the real cleanup operation, tenant predicate and polling inside the Worker.
async function serveCleanupRoute(request, response, url, context) {
  const action = cleanupAction(request.method, url);
  if (!action) return false;
  const { runId, cleanedEnvironments, cleanupAppId } = context;
  if (!cleanupAppId && !context.settingsAppIds) {
    json(response, 404, { error: "cleanup fixture disabled" }, runId);
    return true;
  }
  if (request.headers.authorization !== "Bearer local-e2e-tinybird-delete-token") {
    json(response, 401, { error: "unauthorized" }, runId);
    return true;
  }
  if (action === "suppress") await serveSuppression(request, response, context);
  else if (action === "delete") await serveDeletion(request, response, url, context);
  else if (cleanedEnvironments.has(action) || context.cleanedApps.has(action))
    json(response, 200, { status: "done" }, runId);
  else json(response, 404, { error: "unknown cleanup job" }, runId);
  return true;
}

function cleanupAction(method, url) {
  if (method === "POST") {
    if (url.pathname === "/v0/datasources/environment_exposure_status_state/delete")
      return "delete";
    if (
      url.pathname === "/v0/events" &&
      url.searchParams.get("name") === "environment_exposure_status_deletions"
    )
      return "suppress";
  }
  return method === "GET" ? url.pathname.match(/^\/v0\/jobs\/([\w-]+)$/)?.[1] : null;
}

async function serveSuppression(request, response, context) {
  const chunks = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const scope = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (scope?.environment_id === "" && context.settingsAppIds?.has(scope.app_id)) {
    context.suppressedApps.add(scope.app_id);
    json(response, 200, { successful_rows: 1, quarantined_rows: 0 }, context.runId);
    return;
  }
  if (
    !context.cleanupAppId ||
    scope?.app_id !== context.cleanupAppId ||
    typeof scope.environment_id !== "string" ||
    !/^[\w-]+$/.test(scope.environment_id)
  ) {
    json(response, 400, { error: "suppression must name a fixture scope" }, context.runId);
    return;
  }
  context.suppressedEnvironments.add(scope.environment_id);
  json(response, 200, { successful_rows: 1, quarantined_rows: 0 }, context.runId);
}

async function serveDeletion(request, response, url, context) {
  const jobId = await recordScopedDeletion(request, url, context);
  if (!jobId) {
    json(response, 400, { error: "deletion must match a suppressed fixture scope" }, context.runId);
    return;
  }
  json(
    response,
    200,
    { status: "waiting", job_url: `${context.origin}/v0/jobs/${jobId}` },
    context.runId,
  );
}

async function recordScopedDeletion(request, url, context) {
  const condition = (await requestParams(request, url)).get("delete_condition");
  const appId = condition?.match(/^app_id = '([\w-]+)'$/)?.[1];
  if (appId && context.suppressedApps.has(appId)) {
    context.cleanedApps.add(appId);
    return appId;
  }
  const environmentId = condition?.match(/environment_id = '([\w-]+)'/)?.[1];
  if (
    !environmentId ||
    condition !== `app_id = '${context.cleanupAppId}' AND environment_id = '${environmentId}'`
  )
    return null;
  if (!context.suppressedEnvironments.has(environmentId)) return null;
  context.cleanedEnvironments.add(environmentId);
  return environmentId;
}

function pipeRows(pipeName, params) {
  // A requested run_id must select the fixture, never just filter rows after the
  // fact. Answering the run-inputs pipe with a different Run would hand back one
  // Run's Exposures under another Run's identity.
  const requestedRunId = params.get("run_id");
  const fixture = LOCAL_E2E_ANALYSIS_INPUTS.find(
    (candidate) =>
      candidate.appId === params.get("app_id") &&
      candidate.environmentId === params.get("environment_id") &&
      candidate.experimentId === params.get("experiment_id") &&
      (requestedRunId === null || candidate.runId === requestedRunId),
  );
  if (!fixture) return [];
  if (pipeName === "analysis_run_inputs") return [fixture.runInput];
  if (pipeName === "analysis_deduped_exposures" && params.get("run_id") === fixture.runId) {
    return fixture.exposures;
  }
  if (
    (pipeName === "analysis_metric_values" || pipeName === "analysis_metric_values_batch") &&
    params.get("run_id") === fixture.runId
  ) {
    // The legacy single-Metric endpoint supplies metric_id. The batch endpoint
    // omits it and receives the Run's full frozen Metric set.
    const metricId = params.get("metric_id");
    return metricId === null
      ? fixture.metricValues
      : fixture.metricValues.filter((row) => row.metric_id === metricId);
  }
  return [];
}

async function requestParams(request, url) {
  const params = new URLSearchParams(url.searchParams);
  if (request.method !== "POST") return params;
  const chunks = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const body = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
  for (const [key, value] of body) params.set(key, value);
  return params;
}

function analysisAccessToken(context) {
  const { issuer, audience, principal, privateKey } = context;
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: "RS256", kid: keyId, typ: "JWT" }));
  const payload = base64Url(
    JSON.stringify({
      iss: issuer,
      aud: audience,
      typ: "access_token",
      auth_door: "device_flow",
      ...principal,
      iat: now,
      exp: now + 3_600,
    }),
  );
  const signingInput = `${header}.${payload}`;
  const signature = createSign("RSA-SHA256").update(signingInput).sign(privateKey, "base64url");
  return `${signingInput}.${signature}`;
}

function base64Url(value) {
  return Buffer.from(value).toString("base64url");
}

function json(response, status, body, runId) {
  response.writeHead(status, {
    "content-type": "application/json",
    "x-splitch-local-e2e-run-id": runId,
  });
  response.end(JSON.stringify(body));
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const runId = process.env.SPLITCH_LOCAL_E2E_RUN_ID ?? "local-e2e";
  createAnalysisSourceServer(runId, {
    settingsAppIds: new Set(LOCAL_E2E_SETTINGS_APPS.map(({ appId }) => appId)),
  }).listen(18788, "127.0.0.1", () => {
    console.log("local-e2e-analysis-source: listening on http://127.0.0.1:18788");
  });
}
