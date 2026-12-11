# The Assignment Store is App-scoped, with one Durable Object writer per Entity

**Status:** accepted; supersedes the interface in
[ADR-0008](./0008-assignment-store-is-dumb-storage-policy-on-the-evaluate-path.md) and the per-key
writer and consistency-window guarantee in
[ADR-0009](./0009-assignment-store-substrate-kv-read-do-write.md)

The evaluate path owns holdover, replay, and write policy. `getAll` reads holdovers from Workers
KV. The App identity authority supplies identity leases per
[ADR-0057](./0057-evaluation-hot-path-uses-identity-leases-and-a-usage-outbox.md).

**The interface is App-scoped and reports the write outcome.**

```
getAll({appId, idType, targetingKey})                  -> Map<experimentId, {runId, variant}>
getWinners({appId, experimentIds, idType, targetingKey})  -> lookup by Experiment ID
put({appId, experimentId, idType, targetingKey, runId, variant, sourceCreatedAtMs})
                                                       -> {status: 'stored' | 'existing', assignment}
putHashed({appId, experimentId, idType, targetingKeyHash, runId, variant, sourceCreatedAtMs})
                                                       -> {status: 'stored' | 'existing', assignment}
```

No call takes an `environment_id`. An Experiment belongs to one Environment
([ADR-0027](./0027-environment-is-a-first-class-axis-under-app.md)), so `experimentId` already pins
it, and one Entity's holdovers for every Experiment in the App share one KV value at
`assignment:{appId}:{idType}:{targetingKeyHash}`. The Targeting Key is HMAC'd with the App's identity
key before storage. `put` says whether this call won first touch or found an earlier winner, so the
caller can tell the two apart without a second read. `putHashed` serves Exposure Ticket redemption,
which never carries the raw Targeting Key
([ADR-0048](./0048-precomputed-evaluations-decouple-resolution-from-exposure-via-exposure-tickets.md)).
The canonical signature, including identity versions, is in
[assignment-store.md](../spec/domain-model/assignment-store.md).

**One writer per Entity, not per Experiment and Entity.** The writer builds the shared per-Entity KV
value from durable winners. ADR-0009's per-key writers each did that against the same value at the same
time and overwrote each other, losing a sibling Experiment's first-touch winner (fixed in #114). The
writer is now addressed by `assignmentWriterName`, `appId:idType:targetingKeyHash`
(`packages/contracts/src/storage-keys-durable-objects.ts`). It stores one winner per Experiment and
owns its KV publication. In production every write first passes the App's holdover inventory
Durable Object, which orders admission against privacy reset and App deletion
([ADR-0056](./0056-privacy-durable-objects-exclude-reset-from-delivery-not-delivery-from-itself.md)).
ADR-0009's input-gate rule still applies: no non-storage I/O between the writer's get and put.

## Considered options

- **Per-key writer and one KV entry per Experiment** — rejected. `getAll` would become a KV list or one
  read per live Experiment on every evaluate. A list is eventually consistent and slower than a get,
  and per-Experiment reads grow with the App's Experiment count.
- **Per-key writer over the shared per-Entity value** (ADR-0009 as first built) — rejected as
  incorrect: concurrent first touches for one Entity lose entries.
- **Per-Entity writer** — accepted. It is the coarse grain ADR-0009 rejected: an Entity in many
  concurrent Experiments funnels its first-touch writes through one single-threaded object. First
  touch happens once per Entity and Experiment, so that rate is bounded by the Entity's live
  Experiments, not its request rate.

## Consequences

- **Distinct Entities share admission.** The App inventory uses ADR-0056's writer-preferred
  readers-writer section. It drains admitted writes before freezing an App. The Entity writer
  retains the exclusive gate for its own winners, KV projection and privacy operations.
- **Remote first touch reserves the Assignment and its delivery together.** SDK and OFREP single
  Evaluation and Exposure Ticket redemption reserve through the existing App inventory and
  per-Entity writer. The writer serializes the claim per Experiment and stores the winning
  Exposure payload with the Assignment. Every later contender drains that same payload. An
  inline Evaluation serves the winning Variant. A competing Ticket is suppressed because the
  browser may have already returned its precomputed Variant.
- **A claim survives interrupted delivery.** The writer arms its alarm before persisting a
  reservation. Delivery stays pending until Event Ingest confirms the reserved Exposure. The
  writer checkpoints that confirmation and schedules KV publication. Inline retries and the
  alarm can finish a pending seal, and the exact Exposure identity and fire time survive
  acknowledgment loss. After repeated delivery failures, the alarm backs off to an hour. The
  writer retries only the Exposure. Serving the winning Variant increments the isolate usage
  counter under the request's billing identity per
  [ADR-0033](./0033-v1-billing-is-an-organization-scoped-evaluation-quota.md). The alarm retries
  KV publication separately for all confirmed winners, spaced at least one second apart per
  Entity key.
- **First Run also reserves.** Run 2 can start while Run 1 waits for its ingest response. Both
  must use the same claim. The first-Run regression measured two direct Assignment calls
  (`/reserve-assignment`, `/deliver`) compared with one before (`/put-assignment`). The
  inventory forwards one writer call in both cases. Success waits for one additional writer
  round-trip, durable alarm registration, delivery checkpoints, and one App suppression KV check. The delivery
  call now includes the existing ingest handoff. This is a call-count measurement in Miniflare.
  KV hits avoid the reservation and delivery calls.
- **Bulk prefetch stays read-only.** On a later or unknown Run, a KV miss can read a reserved
  winner and omit the Ticket. The Run number comes from the internal Config Store snapshot.
  Bulk groups the requested Experiments by whether their lookup needs the active identity epoch. A Ticket minted before a winner exists can later lose the
  claim during redemption.

- **Existing records and older callers.** A legacy writer row is a committed winner. Old
  internal `/put` callers retain put-if-absent behavior and wait for KV publication. They retry if a
  reservation is pending.
  Already-sealed redemption claims resume through the previous holdover outbox. Convex and
  Cloudflare local stores still make their own first-touch decision before forwarding their
  Exposure. Their caller contract is independent of remote reservation.

## Rollout

[Prepare and verify the legacy Assignment snapshot](../spec/platform/assignment-legacy-snapshot.md)
before enabling the coalesced writer. Keep imported winners and pending publication checkpoints
available to any rollback build.

Deploy the Control Plane's frozen Run lookup, then Event Ingest's reserved Exposure route,
then switch Evaluation traffic to the new Worker. A retained Run uses its frozen Targeting Key
type when the live Experiment has changed. An unavailable lookup leaves delivery pending.
The reserved route attests the event identity and original fire time. An older Event Ingest
returns a routing error on that path and the writer retains the pending payload for retry.
The remote guarantee applies once requests and old write-behind work using the previous
Exposure-before-Assignment ordering have drained. Older SDKs can keep sending the existing SDK
requests and Tickets. Old Evaluation Worker code does not understand pending writer records.
Once reservations exist, roll back with a build that retains the reservation reader and
delivery and KV projection protocols. Keep the reserved ingest route available while any
reservations are pending.
