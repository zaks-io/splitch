# Assignment Store substrate: KV read / DO write

The Assignment Store port (`getAll` / `put`) maps onto two Cloudflare primitives: Workers KV for
reads, a per-Entity Durable Object for writes. Each covers the other's weakness.

## Interface contract

```
AssignmentStore:
  getAll({ appId, idType, targetingKey, identityVersion? })
    → Promise<Map<experimentId, { runId: string; variant: string }>>

  getWinners({ appId, experimentIds, idType, targetingKey, identityVersion? })
    → Promise<{ get(experimentId): { runId, variant } | undefined }>

  put({ appId, experimentId, idType, targetingKey, identityVersion?,
        runId, sourceCreatedAtMs, variant })
    → Promise<{ status: 'stored' | 'existing'; assignment: { runId, variant } }>

  putHashed({ appId, experimentId, idType, targetingKeyHash, identityVersion?,
              runId, sourceCreatedAtMs, variant })
    → same result  // Exposure Ticket redemption never carries a raw Targeting Key
```

`getAll` returns all stored holdovers for this Entity across all Experiments in one call. The map
key is `experimentId` (string). A missing entry means KV has no visible holdover for that Experiment.

`idType` is explicit in both key and call signature even when an Experiment pins one Entity type.
It is a cheap guard against Targeting Key _value_ collisions across Entity types (a `session` id
that equals a `user` id). Mirrors Statsig's `<userId>:<idType>` keying.

## Physical split

### `getAll` → Workers KV only

The substrate derives `targetingKeyHash` using the privacy lifecycle HMAC before constructing any
physical key. The raw Targeting Key never appears in KV key names or DO names.

- KV key: `assignment:{appId}:{idType}:{targetingKeyHash}` — the per-Entity read key (no
  `experimentId`), so one `getAll` returns every Experiment's holdover for this Entity in a
  single round-trip per retained identity epoch
- Value: `Map<experimentId, { runId, variant }>` carried under a KV envelope that holds the
  single `schemaVersion` (entries themselves carry no `schemaVersion`; the version is
  envelope-level only — see `AssignmentStoreValueSchema` / `kvEnvelope` in
  `@splitch/contracts` and [contracts-and-validation.md](./contracts-and-validation.md);
  Zod-validated on read)
- Latency: ~10ms edge-local (read from nearest POP replica)
- Consistency: eventually consistent; up to ~60s propagation lag across POPs
- Evaluation starts with KV. It asks the writer for the Experiment's winner on an ambiguous miss.
  Privacy identity authority and configuration use their own Durable Objects.

### `put` → per-Entity Durable Object

- DO name: `{appId}:{idType}:{targetingKeyHash}` via `assignmentWriterName`
- One DO per Entity serializes every Experiment entry merged into that Entity's KV value
- Atomic `get → check absent → put`: the DO's input gate ensures no intervening non-storage I/O
  between get and put (use `blockConcurrencyWhile` or keep the storage access synchronous)
- **First writer wins:** remote first touch reserves the Entity's Experiment slot and stores the
  retry payload atomically. Legacy `put` preserves the existing winner and refuses an unaccepted Exposure.
  Request callers receive a retryable error. The legacy outbox retries up to its configured limit.
- **One KV publication per second per Entity key.** The writer builds one value from every
  confirmed winner. It schedules an alarm and marks the Entity projection pending before committing
  a winner that needs publication. It checkpoints the completed version only after KV acknowledges
  the write. New winners for the same Entity can join the next publication. Legacy `put` waits
  for that publication before acknowledging completion.

Before hosted activation, import KV-only winners from the
[verified legacy Assignment snapshot](./assignment-legacy-snapshot.md). This lets an Entity
writer resolve an absent slot and publish a complete value using durable storage. Imported
winners keep the original Run and Variant. An Entity cutoff treats the missing source timestamp
as historical and purges the imported row.

The App inventory durably registers each writer under a shared section. Distinct Entities
can proceed concurrently after admission. App identity reset, deletion and inventory snapshots
take the writer-preferred exclusive section, which drains admitted writer calls. The writer
reserves, publishes, exports and purges under its own Entity gate. Legacy outbox calls that can
return to the inventory run outside the App's exclusive section. See
[ADR-0056](../../adr/0056-privacy-durable-objects-exclude-reset-from-delivery-not-delivery-from-itself.md).

## DO atomicity and crash-recovery guarantee

The DO's `get → check absent → put` must be wrapped in `blockConcurrencyWhile` (or kept as a
single synchronous storage operation) so the input gate's atomicity holds. Durable Object storage
is itself durable (persisted to disk, not RAM); a DO crash between get and put results in neither
operation being visible — the storage write is atomic at the Cloudflare layer. Two POPs racing a
first-touch therefore have exactly one winner: the DO guarantees it, not application-level retry.

This is distinct from the KV consistency window: the DO is the serialization point; KV is the
read-replica. The DO's durability guarantee means "exactly one true first-touch winner." KV's
consistency window means "up to ~60s before all POPs see the winner's Variant."

## Consistency window

A first touch on SDK or OFREP single Evaluation, or Exposure Ticket redemption, reserves
the Assignment and its delivery before ingest. The writer replays the reserved payload
on request retry or alarm. Event Ingest confirmation lets the remote caller finish. The Entity
alarm publishes the confirmed winner to KV and retries failures without sending the Exposure
again. Entity deletion commits its source cutoff and deletes covered winners under the Entity
gate. App reset fences destroyed identity versions under the same gate. Both complete only after
removing the old KV projection or rewriting it with surviving winners. A later retry reads the
current durable winners and observes the cutoff or reset fence.

KV can lag a writer commit. On a miss in a later or unknown Run, remote read-only resolution
checks the writer. An existing winner yields its Variant and no Ticket. A confirmed KV hit
skips the writer. Any live Run can reserve first touch because a subsequent Run can start
while the preceding request is in flight. See
[ADR-0064](../../adr/0064-assignment-store-is-app-scoped-with-one-writer-per-entity.md) for
timing and rollout.

For each new Activation, Event Ingest calls the Assignment writer for every retained Entity
identity in parallel. Each writer reads all bound Experiments in one request and returns only
confirmed winners that survive its privacy fence. A matching KV entry can outlive an Entity
deletion or omit a sibling Exposure, so current writers resolve Activation without a KV read.

During a rolling deployment, an older writer may have only the whole-Entity export. For those
writers, Event Ingest also reads the KV projections in batches of up to 100 keys. An unfenced
KV-only winner remains eligible for import. If a bound durable reservation lacks a matching
confirmed projection, or a surviving bound reservation has a privacy fence, the legacy protocol
cannot prove its delivery. Ingest leaves the Metric Event unclaimed. An API Key receives a retryable 503. A Client Key
receives the same 409 as an Entity without a confirmed Exposure.
A cutoff with no surviving winner discards the stale projection.

## DO scale (unlimited)

Cloudflare supports millions of DOs; idle DOs hibernate with zero compute cost (bytes-at-rest only).
One DO per Entity serializes that Entity's Experiment writes. The App inventory still owns each
durable admission, which makes its storage a shared dependency. The SPL-799 workerd regression
drives 200 distinct Entities concurrently through one App inventory. It measures local overlap
and throughput with a fixture Event Ingest binding. Hosted capacity depends on Cloudflare
routing, storage and Event Ingest latency.

## Holdover retention

Holdovers for ended Runs are meant to be retained in the DO and KV until the Experiment is archived
or deleted, with Experiment cleanup removing its entries from the shared Entity value rather than
deleting sibling Experiment holdovers. That cleanup is not implemented yet: Experiment archive only
updates the D1 row, and the writer exposes no Experiment-scoped removal, so records persist until App
or Entity deletion purges them. Entity deletion purges matching writer rows and rewrites or deletes the KV
value after the tombstone is committed; a durable cutoff rejects stale writes while preserving
newly collected Assignments. App identity reset separately fences destroyed identity versions.

## Sources

- [Cloudflare Workers KV write limits](https://developers.cloudflare.com/kv/platform/limits/)

- [../../adr/0009-assignment-store-substrate-kv-read-do-write.md](../../adr/0009-assignment-store-substrate-kv-read-do-write.md)
- [../../adr/0001-assignment-is-pure-not-an-event.md](../../adr/0001-assignment-is-pure-not-an-event.md)
- [../../adr/0006-run-boundary-sticky-experience-counted-in-old-run.md](../../adr/0006-run-boundary-sticky-experience-counted-in-old-run.md)
- [../../architecture/assignment-store-seam.md](../../architecture/assignment-store-seam.md)
- [privacy-data-lifecycle.md](./privacy-data-lifecycle.md)
