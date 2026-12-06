# SDK integration with the Assignment Store

How the evaluate path consumes the Assignment Store (holdover pre-load, ordering, fallback).
The Evaluation Worker consumes the Assignment Store. The HTTP SDK does not access KV or Durable
Objects directly.

## Assignment Store interface (from architecture seam)

```
interface AssignmentStore:
  getAll({ appId, idType, targetingKey, identityVersion? })
    -> Promise<Map<experimentId: string, { runId: string; variant: string }>>
  getWinner({ appId, experimentId, idType, targetingKey, identityVersion? })
    -> Promise<{ runId, variant } | null>
  put({ appId, experimentId, idType, targetingKey, runId, variant,
        identityVersion?, sourceCreatedAtMs? }) -> Promise<{ status, assignment }>
  putHashed({ appId, experimentId, idType, targetingKeyHash, runId, variant,
              identityVersion?, sourceCreatedAtMs? }) -> Promise<{ status, assignment }>
```

The Worker reads KV and may read the writer on a later or unknown Run. Every exposing remote
request reserves at the writer before Event Ingest. The writer keeps the first-touch payload
until it confirms delivery and projects the Assignment. The SDK uses the same HTTP routes.

`getAll` is a **per-Entity batch read**: its logical key is `(appId, idType, targetingKey)` — note it
does **not** take `experimentId`. One round-trip returns every Experiment's holdover for this
Entity as `Map<experimentId, {runId, variant}>`, so the evaluate path reads holdovers once
per request, not once per flag. The Map key is an `experimentId` string; the evaluate path
accesses `held.get(experimentId)`. The Durable Object that serializes `put` is addressed by
`(appId, idType, targetingKeyHash)` and stores entries per Experiment. One Entity's Experiment
writes share a serializer so their read-merge-writes cannot overwrite the same KV blob. The
Assignment Store derives `targetingKeyHash` before touching KV or Durable Objects. Ticket
redemption calls `putHashed` because a ticket contains only the pseudonym, never the raw key.

## Evaluate-path ordering

The Worker validates the credential and identity generation, loads Flag and Run configuration,
and checks KV for an Assignment. A writer lookup can recover a previous winner when KV misses.
If resolution may expose, the writer reserves the candidate and its delivery before Event Ingest.
Only the reserved Exposure is sent. A competing request serves the winning Variant. The writer
finishes delivery on a retry or alarm and publishes the confirmed Assignment to KV.

## idType cardinality: why it is a required request field

The Assignment Store key includes `idType` to guard against Targeting Key value collisions
across Entity types (e.g., a `session` id that happens to equal a `user` id). It is a
**required field on the wire** (`EvaluateRequest`), carried through to the `getAll` call; the
Worker neither derives nor defaults it (ADR-0007). The SDK client applies a `'user'` default
**before** assembling the request when the caller omits `idType` (ADR-0036), so the wire field
is always populated — the defaulting is a client ergonomic, not a server behavior.

An Experiment pins one idType at Run creation. The SDK presents the idType the caller
provided; the Worker validates it matches the Experiment's pinned idType and returns a
`400 VALIDATION_ERROR` if not.

## Holdover invariants

- **Replay, no re-compute:** holdover always returns `winner.variant` verbatim.
  `assign()` is never called for a holdover Entity. This is correct even if the new Run's
  assignment config differs — the holdover Entity keeps its prior Variant (sticky experience,
  ADR-0006).
- **No new Exposure for holdovers:** the pipeline must NOT fire a new Exposure for a
  holdover read. The holdover Entity is still counted under `winner.runId` (its original
  Run), not the live Run. The holdover is invisible to the new Run's analysis denominator.
- **No Assignment Store write on holdover read:** the Worker does not call `put` for a
  holdover. The entry already exists; the DO's `putIfAbsent` would be a no-op anyway, but
  the Worker skips the round-trip.

## Assignment Store read failure

A KV infrastructure read failure or a present-but-malformed blob raises `AssignmentStoreError`.
The evaluate path returns `reason: ERROR` with `INTERNAL_SERVER_ERROR`, logs the failure, and
produces no Exposure decision. It never treats a failed production KV read as an empty holdover map.
Conflicting records across retained identity epochs fail the same way.

A KV miss leaves the Experiment out of the map. Later Runs check the writer before treating the Entity as fresh. The shared
evaluator still warns and falls through for an untyped error from another adapter; production
`KvAssignmentStore` wraps infrastructure and parse failures in the typed error.

## Run boundaries and retries

The first-touch authority protects a concurrent Run transition even when neither POP has a
KV entry yet. Bulk SDK and OFREP prefetch never reserve. A Ticket redeemed after another
request wins the slot can return `suppressed`. No SDK contract fields change.

The writer can recover an interrupted handoff independently of the SDK retry. The SDK can
also retry with the same Evaluation idempotency key or Exposure identity. See
[ADR-0064](../../adr/0064-assignment-store-is-app-scoped-with-one-writer-per-entity.md).

## Sources

- [ADR-0007](../../adr/0007-assignment-store-is-a-sibling-seam-not-behind-the-provider.md)
- [ADR-0008](../../adr/0008-assignment-store-is-dumb-storage-policy-on-the-evaluate-path.md)
- [ADR-0009](../../adr/0009-assignment-store-substrate-kv-read-do-write.md)
- [ADR-0006](../../adr/0006-run-boundary-sticky-experience-counted-in-old-run.md)
- [architecture/assignment-store-seam.md](../../architecture/assignment-store-seam.md)
