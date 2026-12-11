# Dedup query contract — first-touch, `__multiple__` quarantine, SRM denominator

The canonical first-touch dedup query is the **single place** where first-touch, the `__multiple__` quarantine, the SRM denominator, and the Conversion Window anchor are all defined. One definition, never hand-copied (ADR-0005, ADR-0010).

## Inputs

- `raw_events` rows with `type = 'exposure'` (see [exposure-event-contract.md](./exposure-event-contract.md))
- Scoped to one `app_id` and `environment_id` (both mandatory, non-defaulted, and injected by the
  analytics proxy)
- Serving requires exact `experiment_id` and `run_id` in addition to App and Environment.

## Canonical first-touch query

```sql
-- Raw-layer shape; physical serving also merges the previous snapshot and tail.
-- Produces one row per (entity_family_hash, run_id).
-- This is the analysis unit: the deduped denominator.
SELECT
  app_id,
  environment_id,
  experiment_id,
  run_id,
  id_type,
  entity_family_hash,
  argMin(targeting_key_hash, (exposure_at, targeting_key_hash)) AS targeting_key_hash,
  MIN(exposure_at)                                               AS first_exposure_ts,
  CASE
    WHEN countIf(isNull(variant)) > 0 OR COUNT(DISTINCT variant) > 1 THEN '__multiple__'
    ELSE MAX(variant)
  END                                                   AS variant
FROM raw_events
WHERE type = 'exposure'
  AND app_id = {app_id: String}
  AND environment_id = {environment_id: String}
GROUP BY app_id, environment_id, experiment_id, run_id, id_type, entity_family_hash
```

The physical dedup determinant is `(entity_family_hash, run_id)`: a Run belongs to exactly one Experiment
in exactly one Environment with one declared Entity type, so `app_id`, `environment_id`,
`experiment_id`, and `id_type` are functionally determined by `run_id`. They appear in the
`GROUP BY` so they pass through to the output as carried scope columns, not because they change
which rows collapse. `environment_id` is in the tuple because Exposures are per-Environment
(ADR-0027) and downstream consumers filter by it; it does not split first-touch.

### Invariants

1. `exposure_at` is the canonical encounter timestamp. Remote producers set it from Splitch receive time; verified trusted adapters may use a bounded durable commit timestamp (ADR-0049). `client_timestamp` is never used in the dedup.
2. `MIN(exposure_at)` per `(entity_family_hash, run_id)` determines first-touch. Late delivery with an earlier encounter time is incorporated on the next query run — this is correct per ADR-0010 (replayability).
3. A null Variant or `COUNT(DISTINCT variant) > 1` within one `(entity_family_hash, run_id)` produces `variant = '__multiple__'`. Given pure `assign()` + authoritative holdover DO + material-edit-opens-new-Run, a variant conflict within one Run is always a defect (config race, SDK bug, or ADR-0003 violation) and must be surfaced loudly, not silently resolved.
4. The query is fully replayable over the complete raw log. Changing the dedup rule (e.g., adding a filter) means rerunning the query — no migration of raw data.

## `__multiple__` handling

| Population                  | Included in SRM denominator? | Included in analysis arms? | Reported separately?                          |
| --------------------------- | ---------------------------- | -------------------------- | --------------------------------------------- |
| `variant != '__multiple__'` | YES                          | YES                        | —                                             |
| `variant = '__multiple__'`  | NO                           | NO                         | YES — as `health.multiple_rate` health metric |

`health.multiple_rate` = `COUNT(*) WHERE variant = '__multiple__'` / `COUNT(*)` per `(run_id)`. Threshold: ~1% triggers an alert; above that signals a real defect.

## SRM denominator shape

```sql
-- Per-arm totals for SRM; analysis-v2 additionally requires the Entity arrival path
SELECT
  run_id,
  variant,
  COUNT(DISTINCT targeting_key_hash)   AS observed_count
FROM <dedup_output>
WHERE variant != '__multiple__'
GROUP BY run_id, variant
```

This is compared against the Run's `declared_allocation` per Variant. One denominator definition everywhere — SRM, Metrics, and Conversion Window anchor all use the same deduped output, never a separate raw-count denominator.

## Physical placement

The dedup query lives in two places (ADR-0024 lambda architecture), both generated from this shared definition:

1. **Copy Pipe** — the batch layer; runs on schedule, writes result to the `deduped_exposures` snapshot datasource.
2. **Real-time tail query** — reads raw rows since the last snapshot and applies the same dedup logic inline.

Serving pipes `UNION ALL` the snapshot with the tail result and re-dedup the union (tail rows may overlap with the snapshot boundary). See [physical-dedup-pipes.md](./physical-dedup-pipes.md).

## Composition with activation gate

The dedup output (`first_exposure_ts`, `variant`) is the direct input to the activation gate JOIN. See [activation-gate-query-contract.md](./activation-gate-query-contract.md).

## Stats engine handoff

The physical serving query groups historical identity aliases by `entity_family_hash`, chooses
the earliest `targeting_key_hash` with `argMin`, and applies Entity deletion cutoffs and App
identity-generation tombstones. The Analysis Worker canonicalizes retained shared-root aliases
before building strict stats rows.

The dedup output feeds the stats engine as per-Entity rows:

```
{ app_id, environment_id, targeting_key_hash, run_id, variant, first_exposure_ts }
```

For Ratio Metrics the stats engine also needs the per-Entity numerator/denominator pair. Delta-method covariance is not recoverable after aggregation. That pair is delivered by metric-specific queries that GROUP BY `targeting_key_hash`, not pre-aggregated here.

## Sources

- [ADR-0005](../../adr/0005-exposure-dedup-first-touch-pipeline-authoritative.md) — pipeline-authoritative, one centralized dedup definition
- [ADR-0010](../../adr/0010-exposure-pipeline-is-a-raw-append-only-log-deduped-at-query-time.md) — first-touch query, MIN(ts), replayability
- [ADR-0011](../../adr/0011-conflicting-variant-entities-quarantined-to-multiple.md) — `__multiple__` quarantine rule
- [ADR-0024](../../adr/0024-physical-exposure-dedup-engine-lambda-snapshot-plus-realtime.md) — lambda architecture, shared dedup definition
- [ADR-0049](../../adr/0049-convex-local-evaluation-uses-nudge-pull-sync-and-transactional-exposure-delivery.md) — trusted local encounter time
- [exposure-pipeline-seam.md](../../architecture/exposure-pipeline-seam.md) — dedup query centralization
