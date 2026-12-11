# Run inputs reach analysis as a Tinybird Run Snapshot written at Start

**Status:** accepted

The analysis engine reads frozen Experiment Run configuration (including the Control Variant) from
the `analysis_run_inputs` Tinybird pipe, but the system of record for Run config is D1 `runs`, and
no bridge existed between them — only the local e2e stub served the pipe (SPL-186). Three
transports were on the table.

## Decision

Direct Start and Approval application use one builder for the frozen Run and its **Run Snapshot**.
It resolves the Control Variant name from the frozen Variant set and serializes the full Tinybird
payload, including the frozen Metric query configuration. One guarded D1 batch commits the Run,
consumes the draft, records the Approval Review when required, and inserts the exact payload into
`run_snapshot_deliveries` (SPL-828).

After commit, both paths immediately attempt the Tinybird Events API append with `wait=true` and
the datasource-scoped `APPEND` token. A successful acknowledgment reports one accepted row and
zero quarantined rows. The direct response reports the outcome in `runSnapshotShipped`. The Run
and its applied Approval remain committed on delivery failure, which the Control Plane reports to
Sentry. Analysis reports `RUN_NOT_FOUND` for a requested Run until its snapshot is available.

The minute cron processes up to ten due rows per tick. A scoped D1 lease expires after one minute
and each claim increments the attempt number. Only that attempt can acknowledge delivery or set
the next retry. The inline attempt waits up to five seconds. On retry, Tinybird has up to twelve seconds to
acknowledge the append under a fifteen-second App identity lease. Both timeouts are bounded by
the remaining identity and delivery leases. Failed attempts back off from one
minute to at most one hour. The minute cron keeps retrying the frozen payload after prolonged
outages. A successful acknowledgment deletes the delivery
row. Hard-deleting a Run also removes its delivery row. App identity reset waits for active App
identity leases, then closes the App to new Starts in the same D1 batch that clears pending
payloads. Start compares the App's reset ID captured when freezing inputs in its D1 guard. After
the analytics purge, release reopens the App under the new reset ID. A stale Start cannot commit
across that reset.

Replay sends the same bytes, including the original `snapshot_at`. Tinybird may retain physical
duplicates in the existing `MergeTree`. Both `analysis_run_inputs` and `analysis_run_bootstrap`
select one row ordered by `started_at` and `snapshot_at`. Identical replays yield the same inputs
and preserve the order of newer Runs and newer snapshots. The datasource keeps its existing
sorting key and retention policy. Historical Runs keep their existing Tinybird evidence.

## Considered options

- **D1 binding on the Analysis Worker.** Rejected. The Analysis Worker is the single Tinybird
  read-isolation point (SPL-52); a D1 binding gives the analysis surface a second data plane and a
  new place to get app-enforced tenant scoping (ADR-0018) wrong.
- **Carry the snapshot in the ADR-0046 delegated `/results` body.** Rejected. It dies on the
  non-request paths: the hourly snapshot-refresh cron (SPL-66) has no gateway request to carry a
  body, and latest-Run resolution would move back into the gateway, splitting StatsInput
  provenance across two sources.
- **Ship it through the ADR-0043 queue-backed microbatch path.** Rejected. One row per Run start
  fits in the guarded D1 batch and existing scheduled Worker. The immediate append gives the
  direct Start response its delivery outcome.

## Consequences

- The Control Plane holds its first Tinybird write credential (previously only Event Ingest
  wrote), scoped by token to the one datasource.
- A Tinybird outage can leave a Run temporarily unavailable for Results. SPL-188 is the
  reconciliation check for D1-vs-Tinybird disagreement.
