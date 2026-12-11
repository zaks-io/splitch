# Storage schemas: D1 experiment, run, metric, and credential tables

D1 column shapes for the experimentation and credential tables (Drizzle-migrated; structurally trusted,
not Zod-re-parsed). Identity and flag-side tables are in [storage-schemas-d1.md](./storage-schemas-d1.md).

Storage shapes carry internals (timestamps, audit, immutability markers) that wire shapes must not
expose. D1 columns are trusted without re-parsing. (ADR-0025 "reuse at the leaf, not the envelope".)

D1 stores every `timestamptz` below as ISO 8601 `TEXT`, and every `boolean` as `INTEGER` 0/1.
These are logical type labels, not native SQLite types. User-reference columns are nullable unless
explicitly marked not null.

---

## D1 tables (Drizzle-migrated; structurally trusted, not Zod-re-parsed)

All tables include `created_at` (and `updated_at` where applicable, timestamp with time zone).
All tables in this file use `app_id` as a mandatory, first-filtered column in every data-access query.
No table has RLS — app_id scoping is enforced by the Worker data-access layer (ADR-0018).

### `experiments`

| Column                  | Type        | Constraints                                                                                                                                           |
| ----------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                    | text        | PK                                                                                                                                                    |
| `app_id`                | text        | FK → apps, not null                                                                                                                                   |
| `environment_id`        | text        | FK → environments, not null (co-scoped with `app_id`, ADR-0027)                                                                                       |
| `key`                   | text        | not null, unique per `(app_id, environment_id)`                                                                                                       |
| `flag_id`               | text        | FK → flags, not null                                                                                                                                  |
| `name`                  | text        | not null                                                                                                                                              |
| `description`           | text        | nullable                                                                                                                                              |
| `hypothesis`            | text        | nullable                                                                                                                                              |
| `owner`                 | text        | nullable; non-material Experiment owner label                                                                                                         |
| `tags`                  | text        | not null, default `[]` (JSON string array); non-material                                                                                              |
| `status`                | text        | not null, default `'draft'`                                                                                                                           |
| `targeting_key_field`   | text        | not null; Evaluation Context **field name** read as the Targeting Key (e.g. `"userId"`)                                                               |
| `targeting_key_type`    | text        | not null; **Entity type label** the key identifies (e.g. `"user"`); stamped as `id_type` on every Exposure row and validated against inbound requests |
| `confidence_level`      | real        | not null, default 0.95                                                                                                                                |
| `default_variant_id`    | text        | nullable; repository-enforced reference to variants                                                                                                   |
| `metrics`               | text        | not null (JSON array of MetricRef)                                                                                                                    |
| `guardrail_metrics`     | text        | not null (JSON array of MetricRef)                                                                                                                    |
| `activation_metric_id`  | text        | nullable; repository-enforced reference to metrics                                                                                                    |
| `conversion_window_ms`  | integer     | not null, default 0                                                                                                                                   |
| `dimensions`            | text        | not null (JSON string array)                                                                                                                          |
| `draft_allocation`      | text        | nullable (JSON `{ [variantName]: number }`); staged allocation for the next Run                                                                       |
| `draft_salt`            | text        | nullable; optional salt override staged for the next Run                                                                                              |
| `draft_targeting_rules` | text        | nullable (JSON `TargetingRule[]`); staged targeting for the next Run                                                                                  |
| `draft_segment_ids`     | text        | nullable (JSON string array); staged Segments to resolve into rules at Start                                                                          |
| `live_run_id`           | text        | nullable; repository-enforced reference to runs                                                                                                       |
| `created_at`            | timestamptz | not null                                                                                                                                              |
| `updated_at`            | timestamptz | not null                                                                                                                                              |
| `created_by`            | text        | WorkOS user ID or deleted-user tombstone                                                                                                              |
| `updated_by`            | text        | WorkOS user ID or deleted-user tombstone                                                                                                              |

The `draft_*` columns are the **staging area for the next Run** (run-state-machine: "Assignment edits
accumulate on the draft; Start is the single reset point"). Assignment-affecting PATCHes write here;
`activation_metric_id` is also part of the draft set (a change to it is an assignment edit). At Start the
Worker resolves `draft_segment_ids` to concrete rules, merges them with `draft_targeting_rules`, and
copies the frozen assignment config (`allocation`, `salt`, `targeting_rules`, `variant_set`) and the
current `default_variant_id` as `control_variant_id` into a new `runs` row. The draft columns are
nullable because a freshly created Experiment has no staged Run yet.

### `runs`

Immutable assignment config columns are marked; Drizzle migrations must not add UPDATE paths for them.

For pre-existing Runs, the `control_variant_id` migration uses the Experiment's current
`default_variant_id` as the best-available backfill. It cannot reconstruct a historical Control that
was not previously stored. New Runs copy and validate the Control against their frozen Variant set
at Start.

| Column                             | Type        | Constraints                                                                                              |
| ---------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------- |
| `id`                               | text        | PK                                                                                                       |
| `app_id`                           | text        | FK → apps, not null                                                                                      |
| `environment_id`                   | text        | FK → environments, not null (co-scoped with `app_id`, ADR-0027)                                          |
| `experiment_id`                    | text        | FK → experiments, not null                                                                               |
| `run_number`                       | integer     | not null; 1-based ordinal within the Experiment; **immutable** (the "Run N" label)                       |
| `status`                           | text        | not null, default `'running'`                                                                            |
| `targeting_key_field`              | text        | not null; EC field name frozen from the Experiment at Start; **immutable**                               |
| `targeting_key_type`               | text        | not null; Entity type label frozen from the Experiment at Start (the Run's `id_type`); **immutable**     |
| `salt`                             | text        | not null; **immutable**                                                                                  |
| `allocation`                       | text        | not null (JSON `{ [variantName]: number }`, keyed by Variant name); **immutable**                        |
| `variant_set`                      | text        | not null (JSON); **immutable**                                                                           |
| `control_variant_id`               | text        | not null; Control identity copied from the Experiment at Start; **immutable**                            |
| `targeting_rules`                  | text        | not null (JSON `TargetingRule[]`; `[]` = all eligible); resolved snapshot frozen at Start; **immutable** |
| `activation_metric_id`             | text        | nullable; Activation Metric frozen at Start; **immutable**                                               |
| `confidence_level`                 | real        | not null; locked at Run Start                                                                            |
| `horizon`                          | text        | not null, default `'sequential'`; locked at Run Start                                                    |
| `target_n`                         | integer     | nullable; sequential tuning, locked at Run Start (5000 when defaulted); null on fixed horizon or legacy  |
| `target_n_source`                  | text        | nullable; `caller` \| `default`; null on fixed horizon or legacy (ADR-0059)                              |
| `analysis_version`                 | text        | nullable; analysis implementation frozen at Run Start; null only on a legacy Run (ADR-0059)              |
| `planned_duration_days`            | integer     | nullable, > 0; planned duration locked at Run Start; null only on a legacy Run                           |
| `planned_duration_override_reason` | text        | nullable; label for a duration that is not whole weeks                                                   |
| `pre_registration`                 | text        | nullable (JSON `PreRegistration`); frozen at Start when supplied; null when omitted (plan 2.2)           |
| `sample_size_locked`               | integer     | nullable; required for fixed horizon                                                                     |
| `decision_family`                  | text        | not null (JSON); locked goal Metric × Variant × Primary Dimension members                                |
| `guardrail_decisions`              | text        | not null (JSON `GuardrailDecision[]`, one per (Metric, treatment Variant)); locked thresholds            |
| `metric_variance_config`           | text        | not null (JSON `MetricVarianceConfig[]`), default `'[]'`; every knob resolved and stated at Start        |
| `config_hash`                      | text        | not null; computed SHA-256; **immutable**                                                                |
| `started_at`                       | timestamptz | not null                                                                                                 |
| `ended_at`                         | timestamptz | nullable                                                                                                 |
| `start_reason`                     | text        | nullable; optional human intent note given at Start; **immutable**                                       |
| `end_reason`                       | text        | nullable; optional human note given at `/end`                                                            |
| `created_at`                       | timestamptz | not null                                                                                                 |
| `created_by`                       | text        | WorkOS user ID or deleted-user tombstone                                                                 |

UNIQUE constraint: `(experiment_id, salt)` — salt unique per Experiment.
UNIQUE constraint: `(experiment_id, run_number)` — run numbers are dense and unique per Experiment.

### `run_start_resets`

One row per App that has undergone an identity reset. The App foreign key cascades on deletion.
The row records the latest reset ID and whether reset currently blocks Run Start. Both Start
paths compare the ID from preparation in the same D1 batch that consumes the draft. The reset
sets the block while ending Runs and clearing pending deliveries, and releases it after purge.

### `run_snapshot_deliveries`

Each guarded Start inserts the exact serialized Tinybird Run Snapshot in the same D1 batch as the
Run. The delivery row is keyed by `run_id` and cascades when the Run is hard-deleted.

| Column           | Type    | Constraints                                                  |
| ---------------- | ------- | ------------------------------------------------------------ |
| `run_id`         | text    | PK, FK → runs, on delete cascade                             |
| `app_id`         | text    | not null, copied from the Run                                |
| `environment_id` | text    | not null, copied from the Run                                |
| `experiment_id`  | text    | not null, copied from the Run                                |
| `payload`        | text    | immutable JSON, scope and Run ID match the delivery row      |
| `attempt`        | integer | not null, increments on claim and fences delivery settlement |
| `due_at`         | text    | next retry or lease expiry                                   |

Acknowledged rows are deleted. App identity reset clears outstanding rows for the App.
See [ADR-0047](../../adr/0047-run-inputs-reach-analysis-as-a-tinybird-run-snapshot-written-at-start.md).

### `run_srm_alarms`

Durable analysis-v2 SRM alarm per Run and kind. The Control Plane Results / Conclude path
INSERT OR IGNOREs the first observed sequential crossing; later membership edits cannot clear it.
v1 and legacy Runs never read or write this table. Deleted with the Run on every cascade /
privacy path.

| Column             | Type        | Constraints                                                  |
| ------------------ | ----------- | ------------------------------------------------------------ |
| `run_id`           | text        | FK → runs, not null; composite PK with `srm_kind`            |
| `srm_kind`         | text        | not null; `exposure` or `activated`                          |
| `first_crossed_at` | timestamptz | not null; first Results/Conclude observation of the crossing |
| `watermark`        | timestamptz | not null; evidence watermark at first observation            |
| `p_value`          | real        | not null; anytime p-value at first observation               |
| `analysis_version` | text        | not null; always `analysis-v2` for writers today             |
| `app_id`           | text        | FK → apps, not null                                          |
| `environment_id`   | text        | FK → environments, not null                                  |

PRIMARY KEY: `(run_id, srm_kind)`.

### `experiment_conclusions`

One immutable decision record per concluded Run. Standalone End creates no row. Every lookup and
insert is first-filtered by `app_id` and co-scoped by Environment, Experiment, and Run.

| Column                        | Type        | Constraints                                                         |
| ----------------------------- | ----------- | ------------------------------------------------------------------- |
| `id`                          | text        | PK; `con_` + 26-character ULID                                      |
| `app_id`                      | text        | FK → apps, not null                                                 |
| `environment_id`              | text        | FK → environments, not null                                         |
| `experiment_id`               | text        | FK → experiments, not null                                          |
| `run_id`                      | text        | FK → runs, not null; unique                                         |
| `selected_variant`            | text        | not null; member of the Run's frozen Variant set                    |
| `config_hash`                 | text        | not null; copied from immutable `runs.config_hash`                  |
| `result_token`                | text        | not null; `sha256:` plus 64 lowercase hexadecimal digits            |
| `data_watermark`              | timestamptz | not null; inclusive `ingest_ts` boundary                            |
| `result_snapshot`             | text        | not null; complete server-owned `StatsOutput` JSON, never truncated |
| `decision_failures`           | text        | not null; JSON `DecisionFailure[]`, always `[]` for a conclusion    |
| `decision_checks`             | text        | not null; every applicable check plus exact inputs and verdict      |
| `target_environment_id`       | text        | FK → environments, not null                                         |
| `target_flag_id`              | text        | FK → flags, not null                                                |
| `target_config_version`       | integer     | not null; version observed immediately before the conclusion commit |
| `proposed_flag_configuration` | text        | not null; complete immutable proposed write projection              |
| `reason`                      | text        | nullable; operator decision rationale, retained without truncation  |
| `concluded_by`                | text        | not null; resolved WorkOS user ID or deleted-user tombstone         |
| `concluded_via`               | text        | not null; resolved auth door                                        |
| `concluded_at`                | timestamptz | not null; same timestamp as the Run's `ended_at`                    |
| `idempotency_key`             | text        | not null                                                            |
| `request_hash`                | text        | not null; SHA-256 of RFC 8785 canonical Conclude input              |

UNIQUE constraint: `(app_id, concluded_by, idempotency_key)`. Exact hash retries return the same
row. Different intent returns `IDEMPOTENCY_KEY_CONFLICT`. No UPDATE or standalone DELETE path exists.
Only parent App deletion removes the row under the App privacy lifecycle.

### `conclusion_approval_requests`

Append-only linkage between one conclusion and its initial or stale-target replacement Approval
Requests. It adds no Approval Request status or Review behavior.

| Column                | Type        | Constraints                                |
| --------------------- | ----------- | ------------------------------------------ |
| `app_id`              | text        | FK → apps, not null                        |
| `conclusion_id`       | text        | FK → experiment_conclusions, not null      |
| `approval_request_id` | text        | FK → approval_requests, not null; unique   |
| `ordinal`             | integer     | not null; 1-based and dense per conclusion |
| `created_at`          | timestamptz | not null                                   |

Composite PK: `(conclusion_id, ordinal)`. A new ordinal is allowed only after the preceding request
is terminal `stale`. Failed application retries the existing pending request; decline creates no
automatic replacement.

### `metrics`

| Column                         | Type        | Constraints                                                                                                                    |
| ------------------------------ | ----------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `id`                           | text        | PK                                                                                                                             |
| `app_id`                       | text        | FK → apps, not null                                                                                                            |
| `key`                          | text        | not null, unique per `(app_id)`                                                                                                |
| `name`                         | text        | not null                                                                                                                       |
| `description`                  | text        | nullable                                                                                                                       |
| `kind`                         | text        | not null                                                                                                                       |
| `event_definition_id`          | text        | nullable; repository-enforced same-App Metric Event Definition, required except for ratio                                      |
| `event_field_name`             | text        | nullable; declared numeric field, required for count/revenue                                                                   |
| `numerator_metric_id`          | text        | nullable; repository-enforced same-App Metric reference; ratio only; must ≠ `denominator_metric_id`; operand must be non-Ratio |
| `denominator_metric_id`        | text        | nullable; repository-enforced same-App Metric reference; ratio only; must ≠ `numerator_metric_id`; operand must be non-Ratio   |
| `winsorize`                    | boolean     | nullable; null means the engine default                                                                                        |
| `winsorize_pct`                | real        | nullable; percent, null means the engine default                                                                               |
| `downside_threshold_pct`       | real        | nullable; percent, on the same scale as `relative_lift_pct`. Set to make this a Guardrail Metric                               |
| `direction`                    | text        | nullable; `higher_is_better` or `lower_is_better`. Null means unstated, read as neutral                                        |
| `cuped`                        | boolean     | nullable; null means the engine default                                                                                        |
| `cuped_coverage_threshold_pct` | real        | nullable; percent, null means the engine default                                                                               |
| `horizon_start_ms`             | integer     | nullable; Retention-only, nonnegative inclusive start                                                                          |
| `horizon_end_ms`               | integer     | nullable; Retention-only exclusive end, greater than start                                                                     |
| `created_at`                   | timestamptz | not null                                                                                                                       |
| `created_by`                   | text        | WorkOS user ID or deleted-user tombstone                                                                                       |

The Worker first requires `event_definitions.family = 'metric'`, then resolves `event_field_name`
against the Event Definition's current published version and records only a named top-level field,
never a JSON path or expression. Binomial Metrics reference the Event Definition and leave
`event_field_name` null. Ratio Metrics reference two same-App non-Ratio Metrics, require distinct
`numerator_metric_id` and `denominator_metric_id`, reject any operand that is itself a Ratio Metric,
reject dependency cycles through Ratio operands, and leave the direct Event Definition fields null.
Create and patch enforce these family, same-App, non-Ratio, distinct, and acyclic operand invariants
before writing.

### `client_keys`

Client Keys are public publishable values. The control plane can retrieve and display
`key_material`; the edge validates requests by hashing the presented material and checking KV.

| Column             | Type        | Constraints                                                                                                                                                                                                                                |
| ------------------ | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `key_id`           | text        | PK                                                                                                                                                                                                                                         |
| `app_id`           | text        | FK → apps, not null                                                                                                                                                                                                                        |
| `environment_id`   | text        | FK → environments, not null (co-scoped with `app_id`, ADR-0027)                                                                                                                                                                            |
| `key_material`     | text        | not null; public value shipped to client code                                                                                                                                                                                              |
| `origin_allowlist` | text        | nullable JSON array; `null` = open to all origins (auto-provision default, loudly flagged via `is_origin_open`); `[]` = closed, serves nothing; non-empty = closed except listed origins. Lock down via `PATCH …/client-key` (ADR-0034 §1) |
| `rate_limit_rps`   | integer     | nullable; new writes are an exact enforceable rps (`1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 25, 30, 50, 60, 75, 100`) or null (100 rps default). Legacy integers may still be present.                                                           |
| `revoked_at`       | timestamptz | nullable                                                                                                                                                                                                                                   |
| `created_at`       | timestamptz | not null                                                                                                                                                                                                                                   |
| `created_by`       | text        | WorkOS user ID or deleted-user tombstone                                                                                                                                                                                                   |

One active Client Key per `(app_id, environment_id)` is enforced by the partial unique
`client_keys_active_env_unique` index where `revoked_at IS NULL`.

### `api_keys`

API Keys are secret. The raw value is surfaced once at creation and is never stored.

| Column            | Type        | Constraints                                                     |
| ----------------- | ----------- | --------------------------------------------------------------- |
| `key_id`          | text        | PK                                                              |
| `app_id`          | text        | FK → apps, not null                                             |
| `environment_id`  | text        | FK → environments, not null (co-scoped with `app_id`, ADR-0027) |
| `key_hash`        | text        | not null, indexed; hash of the secret value                     |
| `scopes`          | text        | not null JSON array                                             |
| `revoked_at`      | timestamptz | nullable                                                        |
| `last_rotated_at` | timestamptz | nullable                                                        |
| `created_at`      | timestamptz | not null                                                        |
| `created_by`      | text        | WorkOS user ID or deleted-user tombstone                        |

## Sources

- [../../adr/0025-zod-first-contract-hono-openapi-hc-client-derived-everywhere.md](../../adr/0025-zod-first-contract-hono-openapi-hc-client-derived-everywhere.md)
- [../../adr/0018-identity-and-operational-state-in-d1-hot-validation-in-kv-audit-in-tinybird.md](../../adr/0018-identity-and-operational-state-in-d1-hot-validation-in-kv-audit-in-tinybird.md)
- [../../adr/0027-environment-is-a-first-class-axis-under-app.md](../../adr/0027-environment-is-a-first-class-axis-under-app.md)
- [../platform/privacy-data-lifecycle.md](../platform/privacy-data-lifecycle.md)
