# Data-plane scale: the request path at 5,000 Evaluations per second per Environment

Target state for the Evaluation and Event Ingest Workers at the
[scale envelope](./scale-envelope.md#design-target). Each section names the specs it supersedes.
The slice that implements a section rewrites those specs in the same PR.

## Flag configuration reads

Decision: [ADR-0067](../../adr/0067-evaluation-reads-immutable-versioned-environment-snapshots.md).

- The Config Store DO writes `config:snapshot:{appId}:{environmentId}:{environmentVersion}` to KV
  after the D1 commit and before broadcast, and stores the latest snapshot in bounded SQLite chunks
  in its own storage. The value is the `ConfigSnapshot` contract
  ([convex-component.md](../sdk/convex-component.md#configuration-snapshot)). It never changes. The
  20 MiB serialized UTF-8 cap is enforced inside the D1 authoring transaction before commit.
- Subscribe handshakes and every `DeltaNudge` carry the current Environment version. A re-pin with
  an unchanged version keeps the cache. A moved version loads the new snapshot.
- A KV miss for an announced version reads that version from the DO, which serves its stored copy
  and rewrites the KV key. Concurrent misses in one isolate share one request.
- Bulk evaluation discovers Flags from the snapshot. A Flag that fails to resolve is a per-entry
  error, not a `503` for the whole response.
- A socket upgrade on the Config Store DO is O(1) in the number of open sockets. Reconnects after a
  failure back off with jitter, with at most one upgrade in flight per subscription.
- Supersedes: [config-store.md](./config-store.md#config-write-failure-contract) "always obtain an
  authoritative D1 snapshot", and [live-updates-do.md](./live-updates-do.md#reconnect-recovery)
  "invalidates the whole cache".

## Identity and credential reads

Decision: [ADR-0068](../../adr/0068-app-identity-leases-refresh-ahead-of-expiry.md).

- App identity leases last 60 seconds and refresh in the background when 30 seconds or less remain.
  A request never uses an expired lease. Reset waits for the persisted lease deadline.
- Credential and revocation reads are memoized per isolate for 5 seconds.
- A redeploy herd of 2,000 cold isolates for one App in 60 seconds gets every lease without an
  authority error. The test runs on real workerd.

## Credential rate tiers

- Each request makes one Rate Limiting binding call against the binding for its tier. There is no
  weighted loop.
- Supported tiers: the 16 existing tiers up to 100 rps, plus 300, 1,000, 2,500, 5,000 and 10,000 rps.
  Each binding has `limit = tier × 10` and `period = 10`. The default stays 100 rps.
- Absent tier is the default. A malformed or unsupported stored tier fails closed.
- The Rate Limiting binding counts per Cloudflare location, so a tier is enforced per location.
  The docs say so, and no doc promises a global counter.

## Usage metering

Decision: [ADR-0069](../../adr/0069-evaluation-usage-is-metered-in-aggregate.md).

- Isolate counters per `(Organization, App, Environment, Flag, runtime, minute)` flush at least once
  per second through `ctx.waitUntil` into the `raw_evaluations` queue as packed messages with a
  unique flush ID.
- The billing rollup counts each flush ID once. Flush failure logs at error with the lost count.
- `evaluate`, `evaluate-all`, and OFREP stop calling the Evaluation commit endpoint for usage.
  `registerAppEvaluation` and its per-commit inventory keys are removed. A one-time cleanup deletes
  existing keys in bounded batches.
- Supersedes: [evaluate-all-endpoint.md](../sdk/evaluate-all-endpoint.md#billing-adr-0033) usage
  outbox wording.

## Ingest admission

Decision: [ADR-0070](../../adr/0070-exposures-take-one-queue-send-and-dedup-downstream.md) item 4.

- Admission is one Rate Limiting binding call per request in the producing Worker, keyed by
  `(App, Environment, stream)`. The binding for the Environment's admission tier is selected
  server-side. The caller cannot supply a budget.
- Tiers: `launch` keeps today's per-stream profile in
  `apps/event-ingest-api/src/ingest-admission-config.ts`. `scale` admits 5,000 requests per second
  per Environment for `raw_events` and `metric_events`.
- The admission tier is stored with the credential record, next to `rateLimitRps`.
- A refusal happens before acceptance and returns the existing retryable `503`.
- Supersedes: [edge-ingest-contract.md](../pipeline/edge-ingest-contract.md#admission-before-buffering)
  gate object.

## Exposure delivery

Decision: [ADR-0070](../../adr/0070-exposures-take-one-queue-send-and-dedup-downstream.md).

- An exposing response follows exactly one awaited Queue `send` of its rows. A send failure returns
  the existing retryable error, and no holdover is written.
- Exposure ID is SHA-256 over `(App, Environment, identity generation, request idempotency
identity, Flag Key)` for `evaluate`, and over the ticket fingerprint for redemption.
- Producers spread rows across 16 `raw_events` queues by Exposure ID.
- Consumers drop rows whose identity generation was reset. They hold one App delivery permit per
  batch across the Tinybird append.
- Redemption claim objects are retired. A replayed ticket answers `accepted`. Deleting the claim
  class is a separate approved Durable Object migration.
- Supersedes: the commit-outbox path in
  [edge-ingest-contract.md](../pipeline/edge-ingest-contract.md#durable-acceptance-boundary), and
  claim states in [exposures-endpoint.md](../sdk/exposures-endpoint.md#redemption-semantics).

## First-touch Assignment writes

Context: [ADR-0064](../../adr/0064-assignment-store-is-app-scoped-with-one-writer-per-entity.md).

- The App inventory lock is a readers-writer section (ADR-0056 pattern). Per-Entity writes take the
  shared side. Reset and delete take the exclusive side.
- First writer wins per `(App, idType, hash)`. The per-Entity writer reserves the winning Exposure
  across Run boundaries before Queue send and KV publication (SPL-812). Concurrent Experiment
  Assignments for one Entity never lose a sibling. Reset or delete cannot recreate an old
  projection.
- KV publication per Entity key is coalesced from durable winners to at most one write per second
  per key, and a failed publication retries from the durable winner.

## Queue consumers

- Messages pack rows up to the 64,000-byte envelope. Consumers run with `max_concurrency` up to 10.
- Per-datasource combining gateways merge rows across invocations into Tinybird requests of up to
  5 MiB, inside the start governor
  ([edge-ingest-contract.md](../pipeline/edge-ingest-contract.md#fixed-drain-governor)). Gateways
  are sharded so no single Durable Object exceeds the 200 rps per-object budget in
  [scale-envelope.md](./scale-envelope.md#request-budgets).
- `raw_events` and `raw_evaluations` may resend an uncertain append. Metric Events keep write-ahead
  attempts.
- Each dead-letter queue has a backlog alert and an operator re-drive command that refuses unknown
  envelope kinds.

## Server local evaluation

Decision: [ADR-0071](../../adr/0071-server-sdks-evaluate-locally-from-the-environment-snapshot.md).

- `GET /api/sdk/snapshot` (API Key) returns `ConfigSnapshot` with `ETag: "<environmentVersion>"`
  from the Evaluation Worker, and `304` from isolate memory.
- `POST /api/sdk/holdover` (API Key) returns one Entity's held Assignments from the KV projection.
- `POST /api/sdk/local-exposures` (API Key) mounts the existing server Exposure handler for the
  general server SDK.
- The server SDK revalidates every 5 seconds with ±20% jitter. It fails loud after 60 seconds
  without a successful revalidation.
- The browser SDK's revalidation and reconnect timers get the same ±20% jitter.

## Integration runtimes

- Cloudflare integration: isolates cache the parsed snapshot per version. They check the version
  against `SplitchState` at most once per second, so a read needs no object call. Holdover,
  Evaluation claims, and the Exposure outbox shard across 32 state objects per installation by
  Targeting Key hash. Existing held Assignments survive the upgrade. Evaluation claims expire after
  24 hours.
- Convex: the component memoizes the parsed snapshot per `environmentVersion`.
- Supersedes: [cloudflare-worker.md](../sdk/cloudflare-worker.md#durable-state) retention and
  single-object state.

## Sources

- [Scale envelope](./scale-envelope.md)
- [ADR-0009](../../adr/0009-assignment-store-substrate-kv-read-do-write.md)
- [ADR-0056](../../adr/0056-privacy-durable-objects-exclude-reset-from-delivery-not-delivery-from-itself.md)
- [ADR-0064](../../adr/0064-assignment-store-is-app-scoped-with-one-writer-per-entity.md)
- [Workers Rate Limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
- [Cloudflare Queues limits](https://developers.cloudflare.com/queues/platform/limits/)
