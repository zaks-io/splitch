# Exposures take one Queue send; dedup, privacy fencing, and admission move off the request path

**Status:** accepted. Amends [ADR-0043](./0043-event-ingest-will-use-durable-queue-backed-tinybird-microbatches.md)
(governor and per-row delivery state), [ADR-0048](./0048-precomputed-evaluations-decouple-resolution-from-exposure-via-exposure-tickets.md)
(redemption claims), [ADR-0056](./0056-privacy-durable-objects-exclude-reset-from-delivery-not-delivery-from-itself.md)
(per-row permits), and [ADR-0057](./0057-evaluation-hot-path-uses-identity-leases-and-a-usage-outbox.md)
decision 3.

## Context

An exposing Evaluation waits on a chain of Durable Objects before it responds: a new commit object
per request, a per-scope admission gate, and per-App privacy and inventory objects. Ticket
redemption adds a per-Environment claim object. Consumers drain each datasource with one invocation
at a time and one row per message, so all of Splitch delivers a few hundred rows per second.
ADR-0010 already makes the raw log append-only and dedups first touch at query time, so most of
this chain buys exactly-once delivery that the pipeline does not need.

## Decision

1. **One durable send.** The Evaluation Worker sends each request's Exposure rows to Event Ingest's
   `raw_events` queues with one Queue `send` and responds after it resolves. Every row has a
   deterministic Exposure ID: from the request's idempotency identity for `evaluate`, and from the
   ticket fingerprint for redemption. Rows are spread across 16 queues by Exposure ID, so no queue
   approaches the 5,000 messages per second per queue limit at the platform target.
2. **Duplicates are expected and collapse downstream.** A retried or replayed send appends a row with
   the same Exposure ID. Query-time dedup collapses it, as ADR-0010 and ADR-0048 already require.
   Redemption claim objects are retired, and a replayed ticket answers `accepted`.
3. **Privacy is fenced per batch.** Each row carries its App identity generation. A consumer drops
   rows from a generation that a reset has destroyed, then holds one delivery permit per App per
   batch, not per row, across the Tinybird append. Reset still cannot complete while a permit is
   held.
4. **Admission is one rate-limit call.** Aggregate ingest admission uses the Workers Rate Limiting
   binding, keyed by `(App, Environment, stream)`, with one call per request. Each Environment has
   an admission tier stored with its credential record. Rows per request are capped by contract.
   No admission object sits on the request path.
5. **Consumers scale and combine.** Queue messages may pack many rows up to the 64,000-byte envelope.
   Consumers run with `max_concurrency` up to 10. Sharded combining gateways merge rows from many
   invocations into Tinybird requests of up to 5 MiB while staying below the 200 rps per-DO ceiling.
   Tinybird request starts stay inside the per-datasource start governor. For `raw_events` and
   `raw_evaluations`, an uncertain append may be resent, because rows carry deterministic IDs.
   Metric Events keep their write-ahead attempts.

## Considered options

- **Keep the outbox chain and shard it.** Rejected. Sharding removes hot spots but keeps several
  serial round trips on every exposing response.
- **Buffer Exposures in the isolate and flush later.** Rejected. A crash would lose acknowledged
  Exposures, and the data would lie.
- **Raise per-datasource request starts instead of combining.** Rejected. Tinybird documents 100
  requests per second per datasource, and request size, not request count, is the throughput lever.

## Consequences

- An exposing Evaluation makes zero Durable Object calls before it responds for returning Entities;
  on first touch of an Experiment-backed Flag, the per-Entity Assignment writer reserves the winning
  Exposure ([ADR-0064](./0064-assignment-store-is-app-scoped-with-one-writer-per-entity.md)) before
  Queue send and coalesced KV publication.
- Sixteen `raw_events` queues and their dead-letter queues are new production resources, created
  by a maintainer before the slice that uses them merges.
- Raw tables hold more duplicate rows. Dedup queries and storage already account for them.
- Tinybird plan capacity, not Splitch, becomes the ingest ceiling. Splitch confirms that capacity
  with Tinybird before certifying the platform target.

## Sources

- [ADR-0005](./0005-exposure-dedup-first-touch-pipeline-authoritative.md)
- [ADR-0010](./0010-exposure-pipeline-is-a-raw-append-only-log-deduped-at-query-time.md)
- [ADR-0034](./0034-edge-abuse-controls-are-a-cloudflare-enforced-product-contract.md)
- [Data-plane scale spec](../spec/platform/data-plane-scale.md#exposure-delivery)
- [Cloudflare Queues limits](https://developers.cloudflare.com/queues/platform/limits/)
- [Workers Rate Limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
- [Tinybird Events API limits](https://www.tinybird.co/docs/forward/ingest-data/events-api)
