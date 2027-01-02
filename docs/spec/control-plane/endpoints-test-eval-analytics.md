# Control-plane-authorized endpoints: test-evaluation, analytics proxy, schema discovery

Request/response shapes for the dry-run test-evaluation endpoint, the Tinybird Experiment and Web
Analytics proxy reads, and the unauthenticated OpenAPI schema discovery endpoint.

These endpoints share control-plane auth and contracts, but they do not all live on one Worker.
Dry-run test-evaluation executes on the **Evaluation Worker**. Analytics proxy reads execute
on the **Analysis Worker**. Both are addressed at the **Control Plane API Worker**, which validates
authority and path scope before delegating over service bindings. OpenAPI schema discovery is served by the **Control Plane API Worker**.
All require a control-plane bearer token unless noted. All requests/responses are
`Content-Type: application/json`. Error shape, pagination, and the shared conventions are described
in [control-plane-endpoint-inventory.md](control-plane-endpoint-inventory.md).

**Per-Environment (ADR-0027).** Test-eval, results, and the audit log are scoped to one Environment,
so they live under `/apps/{app_id}/envs/{environment_id}/…`. A dry-run resolves against _that_
Environment's Flag Configuration; results read _that_ Environment's Exposures.

## Test-evaluation endpoint (dry-run)

### `POST /apps/{app_id}/envs/{environment_id}/flags/{flag_key}/test-eval`

Resolves the Flag **in this Environment** for a given Evaluation Context without firing an Exposure or
writing the Assignment Store. It may read holdover state to report `holdover_replay`. Lives behind the
control-plane token (never Client/API Key). Returns the resolution reason, which the public evaluate
endpoint must never reveal.

**Request body:**

```
{
  evaluationContext: {
    targetingKey: string,
    idType: string,
    attributes: Record<string, boolean | string | number | unknown[]>
  }
}
```

**Response:**

```
{
  variantName: string,
  value: VariantValue,
  liveRunId: string | null,
  resolutionReason: "SPLIT" | "TARGETING_MATCH" | "DEFAULT" | "DISABLED" | "CACHED",
  reason:
    | {
        type: "holdover_replay",
        priorRunId: string
      }
    | {
        type: "rule_matched",
        ruleId: string,
        ruleName: string | null,
        priority: number,
        selection: "direct" | "percentage_rollout",
        rollout: { variantWeights: { variantName: string, weight: number }[] } | null
      }
    | { type: "baseline_rollout", rollout: { variantWeights: { variantName: string, weight: number }[] } }
    | { type: "fresh_assignment" }
    | { type: "default_disabled" }
    | { type: "no_match_default" }
}
```

The canonical request and response envelopes live in
[../contracts/request-response-envelopes-conventions.md](../contracts/request-response-envelopes-conventions.md).
`resolutionReason` is the flat token used by API-Key `verify` and local trusted adapters for the
same state. `reason` is a Zod discriminated union on `type`. `rule_matched` carries enough info for a human
or agent to identify which Targeting Rule fired. Percentage Rollout outcome is implied by the
`selection` field; the bucket and salt are not exposed in the response. `fresh_assignment` means the
live Run assignment determined the Variant. `holdover_replay` names the prior Run that owns the
sticky experience.

**Invariant:** wired to no write path — no Exposure log row, no Assignment Store `put()`, by
construction (ADR-0026).

## Analytics proxy endpoints

Tinybird is never queried directly by clients or agents. The Analysis Worker proxies analytics
reads, injecting `app_id` and `environment_id` from the auth/path context (mandatory, non-defaulted).
Web Analytics uses the same Worker and shared typed control-plane client as Experiment results. It
does not add a direct Tinybird credential, browser-to-Tinybird request, standalone analytics
service, or separately authored panel, CLI, and MCP contracts. Its purpose-built route and response
contracts live in [endpoints-web-analytics.md](./endpoints-web-analytics.md).

### `GET /apps/{app_id}/envs/{environment_id}/experiments/{experiment_id}/results`

### `POST /apps/{app_id}/envs/{environment_id}/experiments/{experiment_id}/results`

Returns an `AnalysisResultsEnvelope` for the live Run, or a specified `runId`, over
this Environment's Exposures. `GET` accepts `?runId=...`; `POST` accepts
`{ "runId": "..." }`. POST additionally accepts `dataWatermark`. Both accept
`view: "detailed" | "concise"`, and `includeExploratory`; GET encodes them as query parameters.
The shared Results producer adds readiness, `blockedBy`, and `reasons`, plus a ship recommendation
when the Run is pre-registered. `view=concise` selects the verdict contract; `includeExploratory`
can attach the detailed statistics. GET has no `dataWatermark` query field. The caller never supplies `app_id` or `environment_id` as
Tinybird parameters. On the public Control Plane door (`api.splitch.dev` / CLI /
Panel), the Control Plane resolves Experiment existence and Run selection in D1
first (ADR-0018): a missing or out-of-scope Experiment is `EXPERIMENT_NOT_FOUND`;
a draft Experiment with no Run answers `200` with `state: "no_run"` and
`recommended_action: "START_A_RUN"` (SPL-305); otherwise the Analysis Worker
injects App/Environment from the validated control-plane token and path context,
then calls the app-scoped Tinybird pipes and `StatsEngine.analyze`. A locked Run
still missing Exposures or Metric Events answers `200` with `state: "no_data"`
naming `missing` (SPL-302). A Run that Started less than five minutes ago and that Analysis
cannot read yet also answers `no_data` with `missing: "exposures"`, because Tinybird acknowledges
the Run Snapshot seconds before a pipe can read it. After five minutes it is `RUN_NOT_FOUND`. MCP tools use the same Control Plane delegation path and D1 gate.

The conclusion-capable Results read adds the server `data_watermark` and deterministic `result_token`
defined in [result-contracts.md](../stats/result-contracts.md#analysis-results-envelope-analysis-worker) to a
`state: "ready"` response. The current ordinary read may omit both; such a response cannot be
concluded and yields `DECISION_RESULT_UNAVAILABLE`. Reading Results never Ends the Run or writes a
Flag Configuration. Conclude must recompute at the observed watermark and match the token; it never
accepts caller-supplied Stats output.

### `POST /apps/{app_id}/envs/{environment_id}/experiments/{experiment_id}/runs/{run_id}/decision-diagnostics`

**Implementation status:** intended contract; no route is registered yet.
Returns the read-only SRM trend and paginated Dimension auto-cuts for one result token. The strict
request, response, ranking, watermark, and tenant-isolation rules are canonical in
[decision-diagnostics.md](../stats/decision-diagnostics.md).

### `GET /orgs/{org_id}/usage`

Returns the Organization's current UTC-month Evaluation usage through the Analysis Worker. The
response is one Organization-wide pool with reporting-only breakdowns by App, Environment, Flag,
SDK/runtime, batch-vs-single, remote-vs-cached, and Exposure-bearing-vs-not. These dimensions do not create
separate meters or quotas. Cached/local rows remain visible in their dimensions but contribute zero
consumed Evaluations. An empty month returns `state: "zero"` with zero counts and empty breakdown
arrays; it is not represented as a missing response.

The Analysis Worker injects `organization_id`, `period_start`, and `period_end` from the validated
Organization path/auth context and reads the scoped Tinybird usage pipe. Callers cannot supply a
different Organization or Tinybird scope. Responses contain identifiers and counts only; raw
Targeting Keys are never returned.

Usage rows are deduplicated by the caller-owned logical Evaluation identity before the UTC-month
window is applied. The canonical first-received row owns the month, so a retry received after a
month boundary cannot appear in both months.

## Exposure status

### `GET /apps/{appId}/envs/{environmentId}/exposure-status`

Operation ID: `environment_exposure_status_get`. Requires App membership and PAT `read` authority.
Returns `{ state: "not_received", firstExposureAt: null }` or
`{ state: "received", firstExposureAt: string }` through the same Control Plane to Analysis
delegation path. The response contract is `EnvironmentExposureStatusResponseSchema` in
`packages/contracts/src/environment-exposure-status.ts`.

## Schema discovery

### `GET /.well-known/openapi.json`

Unauthenticated. Returns the OpenAPI 3.1 document derived from the Zod route registry when requested.
Agents can fetch this at handshake time to discover all tool schemas.

`info.version` carries the deployed commit SHA, the same build identity `GET /health` reports as
`deployedCommitSha`, so a consumer can tell two emitted documents apart. Hosted targets refuse to
serve the document without one; `local` and `pr-ci` have no deployment and report the target name.

## Sources

- [../../adr/0023-remote-mcp-and-cli-as-parity-skins-over-a-shared-typed-client.md](../../adr/0023-remote-mcp-and-cli-as-parity-skins-over-a-shared-typed-client.md)
- [../../adr/0025-zod-first-contract-hono-openapi-hc-client-derived-everywhere.md](../../adr/0025-zod-first-contract-hono-openapi-hc-client-derived-everywhere.md)
- [../../adr/0026-test-evaluation-endpoint-dry-run-never-exposes.md](../../adr/0026-test-evaluation-endpoint-dry-run-never-exposes.md)
- [../../adr/0027-environment-is-a-first-class-axis-under-app.md](../../adr/0027-environment-is-a-first-class-axis-under-app.md)
- [../../adr/0018-identity-and-operational-state-in-d1-hot-validation-in-kv-audit-in-tinybird.md](../../adr/0018-identity-and-operational-state-in-d1-hot-validation-in-kv-audit-in-tinybird.md)
