# Evaluation usage is metered in aggregate, not committed per request

**Status:** accepted. Amends [ADR-0057](./0057-evaluation-hot-path-uses-identity-leases-and-a-usage-outbox.md)
decisions 2 and 3, and the counting and ledger rules of
[ADR-0033](./0033-v1-billing-is-an-organization-scoped-evaluation-quota.md).

## Context

Every successful Evaluation waits for a usage row to become durable in Event Ingest before it
responds. That costs a new Durable Object per request, an aggregate admission charge, and per-App
inventory writes, six to nine object round trips in all. The admission budget for `raw_evaluations`
is 250 rows per second per Environment, so usage metering alone caps an Environment at about 250
Evaluations per second. The per-commit inventory key is never deleted outside an App identity
reset, so one busy App would hit the 10 GB Durable Object storage limit.

## Decision

1. **Count in the isolate.** The Evaluation Worker counts served Evaluations in memory per
   `(Organization, App, Environment, Flag, runtime, minute)`. A counter is incremented when a
   successful response is produced, using ADR-0033's existing counting rules.
2. **Flush asynchronously and pack.** An isolate flushes its counters at least once per second,
   through `ctx.waitUntil`, as packed messages sent directly to the `raw_evaluations` queue. Each
   flush carries a unique flush ID. Usage reaches Tinybird as rows whose `evaluationCount` is the
   window's total.
3. **Count each flush once.** Queue delivery is at-least-once. The billing rollup counts each flush
   ID once, so a redelivered flush never charges twice.
4. **Loss under-bills, never over-bills.** An isolate that crashes before flushing loses at most its
   unflushed window. Flush failures and loss rates are operator faults with alerts. They never fail
   or delay the customer's response.
5. **A served response is the unit.** Each successful response counts once. An SDK retry that
   Splitch serves again counts again. `Idempotency-Key` is still accepted on `evaluate` but no
   longer gates usage.
6. **Quota enforcement is unchanged.** The hot path still checks Splitch's own quota projection.

## Considered options

- **Keep a durable usage row before every success.** Rejected. It puts several object round trips
  and a per-Environment admission cap on every Evaluation.
- **Exact Durable Object counters on the request path.** Rejected. One counter object per
  Organization or Environment becomes the hot spot this removes.
- **Analytics Engine as the meter.** Rejected again for the ADR-0033 reason: it samples.

## Consequences

- `evaluate` and `evaluate-all` stop calling the Evaluation commit endpoint for usage. The per-commit
  App inventory key goes away with it.
- ADR-0033's rule that a retried successful Evaluation must not be charged twice is replaced by
  decision 5. The billing docs and usage reports state it.
- Usage can trail real time by the flush interval plus queue and Tinybird delay. Quota projection
  already tolerates rollup delay.
- The harness reports flushed counts against served counts so the loss rate is measured.

## Sources

- [ADR-0033](./0033-v1-billing-is-an-organization-scoped-evaluation-quota.md)
- [ADR-0043](./0043-event-ingest-will-use-durable-queue-backed-tinybird-microbatches.md)
- [ADR-0057](./0057-evaluation-hot-path-uses-identity-leases-and-a-usage-outbox.md)
- [Data-plane scale spec](../spec/platform/data-plane-scale.md#usage-metering)
- [Workers `waitUntil`](https://developers.cloudflare.com/workers/runtime-apis/context/#waituntil)
