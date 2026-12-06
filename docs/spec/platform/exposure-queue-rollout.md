# Exposure queue rollout

SPL-800 adds 16 Exposure queues and 16 dead-letter queues per deployment target. Evaluation uses
the decimal-indexed producer bindings `RAW_EVENTS_QUEUE_0` through `RAW_EVENTS_QUEUE_15`. Event
Ingest binds `RAW_EVENTS_DLQ_0` through `RAW_EVENTS_DLQ_15` for terminal outcomes and consumes the
corresponding queues with a batch size of 100, a one-second batch timeout, concurrency one per
shard, and seven retries. Shard numbers in resource names are zero-padded.

| Target         | Exposure queues                                                                       | Dead-letter queues                                                                            |
| -------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Local          | `splitch-raw-events-local-00` through `splitch-raw-events-local-15`                   | `splitch-raw-events-local-00-dlq` through `splitch-raw-events-local-15-dlq`                   |
| Shared preview | `splitch-raw-events-shared-preview-00` through `splitch-raw-events-shared-preview-15` | `splitch-raw-events-shared-preview-00-dlq` through `splitch-raw-events-shared-preview-15-dlq` |
| Production     | `splitch-raw-events-00` through `splitch-raw-events-15`                               | `splitch-raw-events-00-dlq` through `splitch-raw-events-15-dlq`                               |

An authorized maintainer can create the hosted queues from the repository root. Check
`pnpm exec wrangler queues list` and run the create commands for missing names in the target
being deployed.

```bash
# Shared preview
for shard in {00..15}; do
  pnpm exec wrangler queues create "splitch-raw-events-shared-preview-${shard}"
  pnpm exec wrangler queues create "splitch-raw-events-shared-preview-${shard}-dlq"
done

# Production
for shard in {00..15}; do
  pnpm exec wrangler queues create "splitch-raw-events-${shard}"
  pnpm exec wrangler queues create "splitch-raw-events-${shard}-dlq"
done
```

Deploy Event Ingest before Evaluation in each target so the admission endpoint and consumers
are active when Evaluation starts sending. The Event Ingest Worker uses its existing
`INGEST_ADMISSION_GATE`, `ENTITY_METRIC_PRIVACY`, and scoped `CONFIG_STORE_WRITER` bindings.
Evaluation uses its existing `EVENT_INGEST` service binding and internal ingest token.

Keep the existing unsharded raw events queue, its DLQ, and the legacy Evaluation commit
outbox available for accepted work and Activation delivery. If Evaluation is rolled back, retain
the shard consumers and Event Ingest endpoints until pending work and queue lag have cleared.

For an Event Ingest rollback, first stop new shard production by rolling back Evaluation and any
other producer that uses the sharded path. Keep an Event Ingest build that supports Exposure
admission and shard consumption running while pending reservations finish and all 16 queues
drain. Check each shard's dead-letter queue and reconcile any remaining deliveries. A build
from before SPL-800 can resume service after the shard consumers are detached and their work
is accounted for. While a producer or pending reservation still uses the admission endpoint,
roll Event Ingest forward with a compatible fix.
