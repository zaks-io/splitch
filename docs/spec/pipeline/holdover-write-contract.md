# Holdover write contract — pipeline → Assignment Store on first Exposure

The pipeline drives the Assignment Store write. This document specifies the trigger, timing, DO semantics, KV propagation, and failure contract. Builds on [edge-ingest-contract.md](./edge-ingest-contract.md); the Assignment Store interface is defined in the platform area spec.

## Two jobs, two authorities

| Job                                                   | Primitive                  | Authority                      |
| ----------------------------------------------------- | -------------------------- | ------------------------------ |
| Experience (what the Entity sees on the next request) | Durable Object → KV        | DO is truth                    |
| Analysis (what the denominator counts)                | `raw_events` → dedup query | Raw log + dedup query is truth |

The writer records which Run owns the Entity's Assignment. The Evaluation Worker uses the winner
to decide whether to seal a fresh Exposure. Analysis counts the resulting raw facts.

## DO key structure

```
slot = (app_id, id_type, targeting_key_hash, experiment_id)
writer_do_name = app_id + ":" + id_type + ":" + targeting_key_hash
```

- `id_type` is the request `idType` after validation against the Run config in KV — see [edge-ingest-contract.md](./edge-ingest-contract.md).
- The key uniquely identifies one Entity's slot for one Experiment across all Runs.
- One writer DO exists per App/Entity identity, with Experiment-keyed entries inside it.
  `assignmentWriterName` in contracts defines the physical name; this serialization prevents
  different Experiments from racing on the same Entity-level KV blob.

## DO value written

```
value = { run_id: string, variant: string }
```

- `variant` is the Variant name (string) assigned by `assign()` or replayed from prior state.
- `run_id` identifies which Run this holdover belongs to (so a returning Entity in Run N+1 knows its prior Run).

## `putIfAbsent` semantics

The DO executes `get → decide → put` atomically (no intervening non-storage I/O between the get and the put — a correctness rule, not re-litigable). This is the serialization guarantee:

1. **Get** the current value for this key from DO storage.
2. **If absent**: write `{ run_id, variant }` (first-touch winner).
3. **If present and same `run_id`**: no-op (Entity already has a holdover for this Run).
4. **If present with different `run_id`**: preserve and return the existing Assignment. The writer
   does not inspect Run identity to decide whether the key exists. The evaluate path replays the
   prior Variant without counting a new Exposure (ADR-0006).

## Remote first-touch delivery

SDK and OFREP single Evaluation and Exposure Ticket redemption use the same Assignment writer.
A positive KV lookup replays the winner. An Exposure candidate follows this order:

1. The App inventory admits the captured identity generation and indexes the writer.
2. The writer reserves the Entity and Experiment slot under its storage gate. The alarm is
   armed before the reservation commits. The record includes the original Exposure payload.
3. The caller asks the writer to deliver. A competing call drives delivery of the existing
   reservation. Only the stored payload goes to Event Ingest. The writer awaits confirmation,
   then checkpoints it and publishes the winner to KV.
4. Inline Evaluation serves the winner if identity admission is still current. The winning
   Evaluation's usage and Exposure seal together. A competing Evaluation seals usage only.
   Ticket redemption acknowledges its own confirmed reservation or suppresses a different one.

Pure bulk prefetch can read winners and mint Tickets. It leaves the reservation to redemption.
This protocol covers the first Run as well as later Runs.

## Failure contract

| Failure                                                   | Recovery                                                                                                                                                                                                     |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Caller stops after reservation                            | The writer alarm delivers the stored payload. Another request can also finish it.                                                                                                                            |
| Event Ingest unavailable or acknowledgment lost           | The reservation keeps the Exposure and its original identity and fire time. Combined commits replay the sealed result for the same key. A repeated Ticket queue handoff carries the same Exposure dedup key. |
| KV write-through fails after the seal                     | The writer retries KV projection from the checkpointed seal.                                                                                                                                                 |
| App/Entity deletion or identity reset                     | App admission or the writer's source cutoff fences stale work. Cleanup removes pending records with the Assignment, and Event Ingest retains its own privacy gates.                                          |
| Queue publication fails after a combined commit is sealed | Event Ingest retries publication from its outbox.                                                                                                                                                            |
| Tinybird permanent failure                                | The raw delivery pipeline retains its reconciliation and DLQ behavior.                                                                                                                                       |

Older `/put` callers retain their established behavior. Already-sealed Ticket claims and local
integration uploads still complete through their existing holdover-write outbox. This outbox
retries Assignment KV completion after those older handoffs. The Event Ingest Worker exposes
separate internal routes for reserved delivery, so code without the new protocol cannot
accept such a request. See [ADR-0064](../../adr/0064-assignment-store-is-app-scoped-with-one-writer-per-entity.md)
for deployment order.

## Holdover retention policy

The DO retains the first stored `(run_id, variant)` per logical Experiment/Entity slot until
explicit cleanup. Starting a new Run never overwrites an existing Assignment.

The KV write-through publishes that retained first Assignment, including when a later put carries
a different Run or Variant.

There is no multi-Run holdover history in the DO. The pipeline's `raw_events` log is the history; the DO is the live pointer. When an Experiment is archived or deleted, cleanup of DO/KV entries is an operational task (the control plane issues a DO delete when the Experiment is deleted). This is bounded by one writer DO per active App/Entity identity.

## Port contract summary (seam interface)

**Boundary:** Evaluation Worker ↔ Assignment Store DO

**What each side owns:**

- The Evaluation Worker resolves the candidate and passes it to the first-touch protocol when
  remote resolution may expose. Legacy callers can still submit an Assignment through `put`.
- The writer reserves one winning payload per Entity and Experiment, owns delivery retry, and
  writes through to KV after ingest confirmation.

**Failure contract:** On `evaluate`, DO/KV failure fails the request before a Variant response. On
exposures redemption, ownership seal failure rejects the item (SDK retains the queue); after ownership is
sealed, an inline writer failure may still return `owned` so the item can be acknowledged while DO
alarm retry continues without re-evaluation until KV-complete or poison. Not a distributed
transaction.

**Deletion test:** Two real adapters exist — (1) the DO-backed Assignment Store (production), (2) an in-memory map (testing/local dev). The seam passes the deletion test.

## Sources

- [ADR-0005](../../adr/0005-exposure-dedup-first-touch-pipeline-authoritative.md) — pipeline drives holdover put
- [ADR-0009](../../adr/0009-assignment-store-substrate-kv-read-do-write.md) — KV read, get-then-put-if-absent atomicity, ~60s propagation window
- [ADR-0064](../../adr/0064-assignment-store-is-app-scoped-with-one-writer-per-entity.md) — App-scoped interface, one writer per Entity, winner lookup on ambiguous misses
- [ADR-0006](../../adr/0006-run-boundary-sticky-experience-counted-in-old-run.md) — holdover Entity keeps prior Run's Variant
- [ADR-0043](../../adr/0043-event-ingest-will-use-durable-queue-backed-tinybird-microbatches.md) — queue-backed Tinybird delivery and recovery contract
