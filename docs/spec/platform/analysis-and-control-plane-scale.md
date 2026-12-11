# Analysis and control-plane scale: large Runs and large Organizations

Target state for Tinybird analysis, the Analysis Worker, and the Control Plane at the
[scale envelope](./scale-envelope.md#design-target). Each section names the specs it supersedes.
The slice that implements a section rewrites them in the same PR.

## Exposure dedup

- First-touch dedup runs per Run and grows with new rows, not with history. An append-mode Copy Pipe
  writes first-touch candidates for each Run's rows ingested past that Run's watermark. Each
  candidate holds `MIN(exposure_at)`, `MIN(variant)`, and `MAX(variant)` per Entity key.
- Serving merges candidates and the real-time tail with the same `GROUP BY`. `MIN(variant) !=
MAX(variant)` yields `__multiple__`, matching the
  [first-touch definition](./physical-dedup-engine.md#first-touch-definition-identical-in-both-layers).
- Entity deletion and App identity reset delete matching candidate rows in the same workflow that
  deletes raw rows. A Run's full replace rebuild stays available as a repair command.
- The Copy Pipe is triggered per Run whose watermark lags, at most once per minute per Run. The
  trigger polls job status and never starts a second job for a Run that is still running.
- The real-time tail filters on the Run's sorting-key prefix. `raw_events` gains a `minmax` skip
  index on `ingest_ts`, so the tail reads only recent granules.
- Supersedes: [physical-dedup-engine.md](./physical-dedup-engine.md#architecture) global replace
  snapshot, and platform invariant 4 for this pipe only. Candidates come from an append Copy Pipe,
  not from a materialized view.

## Results from sufficient statistics

- Tinybird returns per-`(Run, Variant, Metric)` sufficient statistics instead of one row per
  Entity. These are count, sums, sums of squares, and the cross-products that CUPED and ratio
  Metrics need. Winsorization runs two passes: pooled caps first, then capped sums.
- The stats engine computes every Result from those statistics. `pnpm stats:golden` passes
  unchanged, and property tests prove Entity-row and statistics inputs agree.
- Supersedes: per-Entity inputs in the [stats specs](../stats/README.md).

## Results cache and attention summaries

- Results are cached by `(runId, analysisVersion, dataWatermark)`. A request whose watermark has not
  moved is served from the cache without a Tinybird query.
- Per-App attention summaries are computed once per watermark advance and served to list views, so
  a list view never computes Results per Run.
- Analysis endpoints are rate-limited per verified principal.

## Control-plane request path

- Control Plane reads use D1 read replication through the Sessions API. Each response returns the
  session bookmark, and the Panel and CLI send it back for read-your-writes.
- Authenticated authorization performs at most one D1 batch for membership, role, and resource
  scope. That batch reads the primary, so a removed member or a revoked role takes effect on the
  next request. Replica lag applies only to resource reads.
- Rate limits for Personal Access Tokens and sessions are keyed by the verified principal after
  authentication. A coarse per-IP limit applies only before authentication, so one corporate NAT
  cannot throttle a whole Organization.
- Supersedes: the address-keyed Personal Access Token attempt limit, which today spends the
  shared actor budget before the token is verified
  ([personal-access-tokens.md](../control-plane/personal-access-tokens.md)).

## Flag edit budget

- A Flag write bumps the Environment's config version once per write, not once per row.
- It upserts one delivery row per installation and builds one snapshot (ADR-0067).
- It completes in at most 8 D1 round trips. Delivery history stays bounded by the existing 30-day
  delivery retention job (`delivery-retention.ts`).
- The Panel invalidates only the query keys a nudge names and refetches with 0 to 500 ms of jitter.
  It never retries a refetch faster than its backoff.

## Bulk Environment operations

- Operations that touch every Flag or every Environment run as jobs. Today these are Environment
  creation, Temporary Environment sync, and a Variant change that resyncs each Environment. Each
  currently pushes every Flag through the Config Store DO inside one request
  (`temporary-environment-sync.ts`, `flag-config-lifecycle.ts`, `flag-definition-handler-utils.ts`).
- The request returns `202` with a job ID once the job is durable. The job runs in resumable batches,
  and each batch stays within the Flag edit budget and sends one nudge.
- Job status is readable through the same API, CLI, and MCP surface (agent parity). Each batch
  reports its own failure.

## Done

- [ ] A Run with 1M exposed Entities renders Results in under 3 seconds.
- [ ] Dedup runtime for one Run grows with rows ingested since its watermark, shown across three
      history sizes.
- [ ] 200 concurrent Panel viewers plus one Flag edit per second keep Panel p95 under 1 second, and
      D1 query p95 under 50 ms.
- [ ] A bulk operation over 1,000 Flags completes without exceeding the Flag edit budget per batch.

## Sources

- [Scale envelope](./scale-envelope.md)
- [ADR-0010](../../adr/0010-exposure-pipeline-is-a-raw-append-only-log-deduped-at-query-time.md)
- [D1 read replication](https://developers.cloudflare.com/d1/best-practices/read-replication/)
- [Tinybird Copy Pipes](https://www.tinybird.co/docs/forward/work-with-data/optimize/copy-pipes)
- [ClickHouse data skipping indexes](https://clickhouse.com/docs/optimize/skipping-indexes)
