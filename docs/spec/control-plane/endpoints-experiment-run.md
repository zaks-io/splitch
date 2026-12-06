# Control-plane endpoints: Experiment and Experiment Run

Request/response shapes for the Experiment and Experiment Run resource groups, including the
draft/start lifecycle.

**Environment-scoped.** Experiments, Experiment Runs, and their Exposures are per-Environment
(ADR-0027), so these endpoints live under `/apps/{app_id}/envs/{environment_id}/…`. An Experiment in
`dev` and one in `prod` are distinct; their data never mixes. `environment_id` accepts an Environment ID or key. App and Experiment path selectors also
resolve through the shared authenticated selector resolver. Reads require App membership; create,
update, Start, End, Conclude, and archive require App admin or owner plus the route's PAT permission.

The lifecycle verb is **Start** (not "publish"): `draft → running → ended`. See
[run-state-machine.md](run-state-machine.md).

All endpoints live on the **Control Plane API Worker** and require a control-plane bearer token. All
requests/responses are `Content-Type: application/json`. Error shape, pagination, and the shared
conventions are described in [control-plane-endpoint-inventory.md](control-plane-endpoint-inventory.md).

## Experiment endpoints

### `GET /apps/{app_id}/envs/{environment_id}/experiments`

### `POST /apps/{app_id}/envs/{environment_id}/experiments`

Body (create draft):

```
{
  name: string,
  description?: string,
  hypothesis?: string,
  appId: string,
  environmentId: string,
  key: string,
  flagId: string,
  targetingKey: string,                 // Evaluation Context field
  targetingKeyType: string,             // Entity type
  metrics: MetricRef[],                 // may be empty
  guardrailMetrics?: MetricRef[],
  activationMetricId?: string | null,
  conversionWindowMs?: number,          // default 0
  dimensions?: string[],
  allocation?: { [variantName: string]: number },
  salt?: string,
  targetingRules?: TargetingRuleInput[],
  segmentIds?: string[],
  confidenceLevel?: number,             // default 0.95
  idempotency_key?: string
}
```

Returns the `ExperimentResponse` contract, including `id`, `appId`, `environmentId`, `flagId`,
`key`, `name`, `status: "draft"`, `liveRunId: null`, and draft fields. The Control Variant derives
from the bound Flag Configuration; there is no create-time `variants` field.
Status is always `draft` on creation; no Run yet.

**Variant availability invariant:** every Variant referenced must be in the Flag's available set for
`environment_id` (ADR-0028). A Variant not promoted into this Environment is rejected with
`VARIANT_NOT_AVAILABLE` — a Run cannot test a Variant that cannot be served here.

`(app_id, environment_id, key)` stays unique including archived rows. Creating a draft whose key is
still held (live or archived) returns `409 EXPERIMENT_KEY_CONFLICT` with `details.status`. Archived
holders also include `details.archivedExperimentId` (keys are not freed or renamed on archive).

### `GET /apps/{app_id}/envs/{environment_id}/experiments/{experiment_id}`

Returns: Experiment including `liveRunId` (null if no running Run), draft allocation, draft targeting.

### `PATCH /apps/{app_id}/envs/{environment_id}/experiments/{experiment_id}`

**Draft assignment-config fields** (accumulate on draft, Start to apply):

```
{
  allocation?: { [variantName: string]: number },  // must sum to 100
  salt?: string,                             // override auto-generated salt
  targetingKey?: string,
  targetingRules?: TargetingRuleInput[],
  segmentIds?: string[],
  activationMetricId?: string | null       // assignment-affecting
}
```

While a Run is running, assignment fields require `stageForNextRun: true` in the PATCH body. The
marker is the explicit distinction between configuring the next Run and attempting to mutate the
live Run. Without it, the Worker returns `409 RUN_FROZEN`; with it, the edit accumulates into the
single next-Run draft the Experiment holds. An omitted field keeps whatever that draft already
holds, so a later staged PATCH never reverts an allocation, salt, Targeting Rule set, or Segment
reference staged by an earlier one. Start remains the only operation that ends the current Run.

What happens to a field the draft has **no** value for is not uniform, and the difference is
material:

| Staged field     | Draft empty at Start                                                            |
| ---------------- | ------------------------------------------------------------------------------- |
| `allocation`     | Carried forward from the running Run's frozen allocation.                       |
| `targetingRules` | Carried forward from the running Run's frozen (already Segment-resolved) rules. |
| `salt`           | **Not** carried forward. Start mints a fresh salt.                              |
| `segmentIds`     | **Not** carried forward. Defaults to the empty list.                            |

The salt row is the consequential one. A staged PATCH that does not set `salt` explicitly leaves
the draft salt null, and Start then generates a new one — so **the next Run re-randomizes the
entire sample**. Every subject may land in a different Variant than it did in the previous Run.
That is deliberate: a new Run is a new bucketing boundary, so an allocation change cannot silently
reshuffle only part of the audience. Reusing an earlier Run's bucketing is not supported: salts are
unique per Experiment (`runs_experiment_salt_unique`), so an explicit `salt` must be one no earlier
Run of the Experiment used. Today a colliding staged salt is accepted by the PATCH and then fails
Start with `500 INTERNAL_SERVER_ERROR` (SPL-820).

`segmentIds` does not carry forward because a Run stores no Segment references at all: Start
resolves Segments into concrete Targeting Rules and freezes those. The resolved rules are what
`targetingRules` carries forward, so traffic is not silently widened; the references themselves
have to be re-staged if the next Run should track a live Segment.

`flagId`, `targetingKey`, `targetingKeyType`, and `activationMetricId` have no draft
column of their own. While a Run is running they are rejected with `409 RUN_FROZEN` even under
`stageForNextRun: true`; the stageable set is exactly `allocation`, `salt`, `targetingRules`, and
`segmentIds`, and nothing else.

**Measurement-config fields** (apply to live Run in place, no reset):

```
{
  metrics?: MetricRef[],                  // post-start additions are Secondary / exploratory
  conversionWindowMs?: number,
  guardrailMetrics?: MetricRef[]     // thresholds locked for decision-valid Guardrails
}
```

Decision-locked fields (`confidenceLevel`, goal
Metric membership, Guardrail thresholds, and Primary Dimensions) cannot be changed for the current
running Run's decision-valid result after Start. Run-only commitments (`horizon`, `targetN`, `sampleSizeLocked`, analysis version, and planned
duration) are chosen at Start, not accepted on Experiment PATCH. Locked decision-family changes
return `DECISION_LOCKED`; exploratory additions do not rewrite the frozen family.

**Non-material fields** (apply in place):

```
{ name?, description?, hypothesis?, owner?, tags? }
```

Returns: updated Experiment, with `liveRunUnaffected: { runId, frozenTargetingRules }` when
assignment fields were staged under a live Run.

### `POST /apps/{app_id}/envs/{environment_id}/experiments/{experiment_id}/start`

Starts the draft as a new Run; ends any running Run.
Body:
`{ review?: { action: "approve_and_apply" }, reason?: string, horizon?: "sequential" | "fixed",
sampleSizeLocked?: number | null, targetN?: number, plannedDurationDays?: number,
plannedDurationOverrideReason?: string, preRegistration?: PreRegistrationIntent,
idempotency_key: string }`
`horizon` and `sampleSizeLocked` are the Run-only half of the decision spec; they exist as columns on
`runs` alone, so Start is where they are chosen and frozen. `horizon` defaults to `sequential`, both
on the request and on an Approval proposal that recorded none. A `fixed` horizon without a
`sampleSizeLocked`, or a `sequential` horizon carrying one, is refused with `VALIDATION_ERROR` rather
than defaulted (ADR-0036). Both fields are part of what `idempotency_key` identifies: a Start retried
under the same key with different intent is refused with `IDEMPOTENCY_KEY_CONFLICT`, never replayed
as the earlier one.
Start also freezes the Run commitments
([ADR-0059](../../adr/0059-runs-freeze-an-analysis-version-and-legacy-runs-read-under-a-labeled-one.md)):
the current `analysis_version`; `targetN`, which defaults to 5000 on a sequential Run and is recorded
as defaulted (`target_n_source: "default"`), and is refused on a fixed horizon; and
`plannedDurationDays`, which defaults to 7 and is at most 365 (one year; an unbounded day count can overflow the decision timestamp the gate computes). A duration that is not whole weeks needs
`plannedDurationOverrideReason`, which is recorded as a labeled override; a reason on a whole-week
duration is refused because it overrides nothing. The caller's values ride the Approval proposal and
are part of what `idempotency_key` identifies; a proposal recorded before they existed resolves to
the same defaults when applied.
Optional `preRegistration` freezes a hypothesis, primary Metric id (must be one of the Run's Metrics),
per-Metric desirability (`higher_is_better` | `lower_is_better`), optional per-Metric MDE and ROPE
(ROPE must use `scale: "absolute"` — relative ROPE is refused with `PREREG_ROPE_RELATIVE_UNSUPPORTED`
because sequential Fieller coverage is unproven; ROPE lower must be strictly less than upper), a
ship rule (`requiredMargin`, `marginScale`, `conflictResolution`: `primary_wins` | `unanimous_goals` |
`any_goal`), and optional `futility` (`off` | `mde_exclusion`; omit freezes as `off`).
Relative ship-rule margins (`marginScale: "relative"`) are refused on a sequential Run with
`PREREG_SHIP_RULE_RELATIVE_SEQUENTIAL_UNSUPPORTED` for the same Fieller-coverage reason; use
`marginScale: "absolute"` or set `horizon` to `fixed`. When `conflictResolution` is
`unanimous_goals` or `any_goal`, every locked goal Metric must appear in `metrics` with
desirability (`PREREG_LOCKED_GOAL_DESIRABILITY_REQUIRED`). `mde_exclusion` requires an absolute MDE
on the primary Metric (`PREREG_FUTILITY_REQUIRES_ABSOLUTE_MDE`); relative MDE alone is refused for
the same Fieller reason. It is immutable after Start. Omitting `preRegistration` leaves Start
behavior unchanged for existing clients. Making a plan mandatory with an override is a later product
decision. Validation failures carry stable issue codes (`PREREG_*`) under `VALIDATION_ERROR`. The
frozen value is exposed on Run reads (`preRegistration`) and on ready results
(`run_commitments.pre_registration`). The ship recommendation (plan 2.4) is computed by the shared
results producer from this freeze.
`reason` is an optional human note capturing _intent_ for the new Run ("testing higher exposure to
v2"). It is stored as the Run's `start_reason` and surfaced by the Run-history timeline alongside the
**derived** assignment-config diff from the prior Run (the timeline never depends on it being present —
see [../frontend/screen-inventory.md](../frontend/screen-inventory.md)). Symmetric with the optional
`reason` on `/end`.
Returns:
`{ experimentId, run: RunObject, previousRunId, approvalRequest: ApprovalRequest | null, frozenTargetingRules, runSnapshotShipped?, next? }`.
`approvalRequest` is null under `allow` and the applied request under `confirm`.
On an allowed Start, `runSnapshotShipped` reports whether the immediate Tinybird append was
acknowledged. If delivery fails, the Run remains started and the Control Plane retries its frozen
Run Snapshot independently of the caller.
When Start commits a Run, `next` points at `experiment_results_get` with `earliestAt` from the
frozen planned duration and `targetN` in `args` (plan 1.5); omitted when not determinable.
See [run-state-machine.md](run-state-machine.md) for transition details.
Auth: App `owner` or `admin`. **Subject to the Environment Policy** (ADR-0029): if this Environment's
Policy gates "Start an Experiment Run" at `confirm`, the proposer is authorized to perform the
inline `approve_and_apply` Review. If the Review is omitted, the server persists the immutable
Approval Request and returns `409 APPROVAL_REVIEW_REQUIRED`; no Run state changes. The CLI
`--confirm` affordance derives `review.action = "approve_and_apply"`; MCP callers supply that
`review` input directly (see
[../contracts/mcp-tool-derivation.md](../contracts/mcp-tool-derivation.md)).

Under `allow`, no Review is required and Start enters the same validated application seam directly.
Future `approve` changes Review authority only: the proposer cannot self-review, and an authorized
distinct principal performs the same `approve_and_apply` action. Authorization and target-version
validation happen before mutation. The Run mutation, Review, resulting version, Approval Request
transition, and bounded audit metadata commit atomically in D1. KV is a post-commit projection.

The request and Review lifecycle, idempotency behavior, stale handling, and fail-loud errors are
canonical in [../contracts/error-responses.md](../contracts/error-responses.md#approval-request-and-review-errors).

### `DELETE /apps/{app_id}/envs/{environment_id}/experiments/{experiment_id}`

Blocked if a Run is `running` (`EXPERIMENT_RUNNING`). Otherwise soft-deletes: sets
`status = archived`, clears `live_run_id`, and retains the Experiment row and every Run row in D1.
Archived Experiments are omitted from default list/get surfaces (GET returns `EXPERIMENT_NOT_FOUND`).
Repeat DELETE of an already-archived Experiment is a no-op success (`{ deleted: true }`) after
authz. Retention is storage-internal for analysis joins (Tinybird / warehouse keys); there is no
control-plane list of archived Experiments or their Runs in this surface. `GET …/runs/{run_id}` by
id remains readable. Parent teardown (Flag / Environment / App delete) hard-deletes archived
Experiments and their Runs as part of the cascade once no non-archived Experiment remains.

## Experiment planning

### `POST /apps/{appId}/envs/{environmentId}/experiment-plan`

Operation ID: `experiment_plan`. This is a read-only POST requiring App membership and PAT `read`.
`ExperimentPlanRequestSchema` and `ExperimentPlanResponseSchema` in
`packages/contracts/src/experiment-plan.ts` define the strict request and response. It plans from a
predeclared MDE or solves MDE from sample size; it never computes post-hoc power. Pass the returned
`targetN` to Start. Invalid inputs return `VALIDATION_ERROR`.

## Experiment Run endpoints

### `GET /apps/{app_id}/envs/{environment_id}/experiments/{experiment_id}/runs`

Returns: list of Runs (all statuses), newest first.

### `GET /apps/{app_id}/envs/{environment_id}/experiments/{experiment_id}/runs/{run_id}`

Returns the full Run wire object, optional `preRegistration`, and `draftTargetingRules` for
comparison with the Run's frozen rules. Storage-only decision columns are not all wire fields.

### `POST /apps/{app_id}/envs/{environment_id}/runs/{run_id}/end`

Ends a running Run. See [run-state-machine.md](run-state-machine.md).
Body: `{ reason?: string }` (optional human-readable note)
Returns: ended Run object.
Auth: App `owner` or `admin`.

This is standalone End for an inconclusive or abandoned Run. It selects no Variant, creates no
Approval Request, and never Promotes a winner. The separate Conclude and winner Promotion route,
wire contract, gate ordering, and recovery behavior live in
[conclusion-and-winner-promotion.md](conclusion-and-winner-promotion.md).

**Note:** PATCH on a Run is intentionally not provided. Run fields are either frozen (assignment
config — immutable by construction) or owned on the Experiment (measurement config). The Run is
a record, not a mutable entity.

## Sources

- [../../adr/0025-zod-first-contract-hono-openapi-hc-client-derived-everywhere.md](../../adr/0025-zod-first-contract-hono-openapi-hc-client-derived-everywhere.md)
- [../../adr/0027-environment-is-a-first-class-axis-under-app.md](../../adr/0027-environment-is-a-first-class-axis-under-app.md)
- [../../adr/0029-environment-policy-configurable-per-change-type-confirmation-gates.md](../../adr/0029-environment-policy-configurable-per-change-type-confirmation-gates.md)
- [../../adr/0018-identity-and-operational-state-in-d1-hot-validation-in-kv-audit-in-tinybird.md](../../adr/0018-identity-and-operational-state-in-d1-hot-validation-in-kv-audit-in-tinybird.md)
