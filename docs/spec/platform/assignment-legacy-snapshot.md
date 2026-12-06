# Prepare the legacy Assignment snapshot

The original Assignment writer wrote one KV value per Entity under the `local-v1` identity
version. SPL-486 switched the active identity and writer together. The V1 namespace was deleted
in #511, while its published holdovers remained in KV. Their KV envelopes hold the Experiment,
Run, and Variant. They carry no source timestamp. V2 writes its winner to durable storage before
it publishes KV. This preparation imports existing KV-only winners into the V2 store so batched
publication can use the complete set of durable winners.

## Prepare the source before activating the writer

1. Approve a maintenance window for the destination namespace. Stop Assignment writers,
   including older deployed versions and legacy outbox delivery, and let in-flight writes
   finish. Hold Activation traffic during preparation because it reads retained winners. Allow
   privacy cutoffs to take precedence over the snapshot.
2. Obtain a verified complete export for the frozen `assignment:` keyspace. Use a source with a
   verifiable inventory and record its namespace, coverage point, row count, and manifest SHA256
   independently of the import process. Cloudflare documents eventual consistency for both Workers
   KV reads and listings. A missing value, a completed cursor traversal, and matching repeated
   scans cannot attest that the export is complete.
   [Cloudflare KV consistency](https://developers.cloudflare.com/kv/concepts/how-kv-works/#consistency)
3. While traffic is held, run the compatible Evaluation Worker in preparation mode with
   `ASSIGNMENT_LEGACY_STATE=prepare`. It accepts imports through the internal App inventory
   binding. Evaluation winner misses, reservations, and legacy puts fail closed in this mode.
   The existing privacy endpoints still work. Individual imports register the Entity before
   writing compatible winner rows. They leave the source KV value intact.
4. Run `prepareLegacyAssignmentSnapshot` from a maintenance Worker bound to the destination
   `HOLDOVER_WRITE_APP_INVENTORY` Durable Object. Pass the verified manifest, the independently
   witnessed expected manifest SHA256 and namespace ID, and the source chunks in manifest order.
   Pass the associated `ASSIGNMENTS_KV` binding as `proofKv`. The function verifies each chunk and
   the writer's acknowledgment for every Entity. A cutoff
   or a destroyed App epoch causes the writer to skip the snapshot entry. Review the fenced
   count against the privacy activity during preparation. A conflicting durable winner or a pending
   Exposure stops preparation for investigation before any new traffic is admitted.
5. Enable the candidate with the returned `ASSIGNMENT_LEGACY_STATE=ready:<manifest-sha256>` after
   the import finishes and the receipts match the source inventory. Preserve this setting in
   subsequent Worker releases. The returned state is evidence of import coverage relative to the
   approved manifest. Keep the source inventory evidence with it.

The manifest is `{ namespaceId, chunks: [{ sha256, keyCount }, ...] }`. Its digest is SHA256 of
the UTF-8 bytes from `JSON.stringify(manifest)`. Each chunk is a UTF-8 JSON array of
`[physicalAssignmentKvKey, rawKvValueString]` pairs, up to 500 keys per chunk. Its digest covers
the exact bytes supplied to the helper. Sort physical keys across the complete export before
chunking. The helper rejects duplicate keys and missing, extra, or modified chunks. It imports
the versioned Assignment envelope directly. Keep the export scoped to hashed Entity addresses and
handle it under the same controls as the Assignment namespace.

## Retry and rollback

Repeat preparation against the same verified snapshot after a transport interruption. The writer
checks its stored winner before inserting, and the same row can be imported again. Preparation
leaves KV intact and uses the existing V2 winner record format. Before activation, you can return
to the prior build after ending the import and verifying that the old traffic path is ready.

After activation, keep the durable winner reader, Exposure reservation protocol, and durable KV
projection in any rollback build. Pause traffic and preserve the imported rows and publication
checkpoints if you need to hold the rollout. Resume using the verified readiness state. A build
that reconstructs a KV value from an eventually consistent mirror is outside the rollback set.
Treat a new import from an old snapshot as a preparation operation. It never reverses a privacy
cutoff.

The local workerd tests exercise preparation followed by an activation restart, an earlier
KV-only winner beside a new sibling under a stale KV miss, conflicting put and reserve calls,
and both privacy fences. A production export and activation require their own evidence and approval.

```sh
pnpm --filter @splitch/evaluation-api test --maxWorkers=2 assignment-legacy-workerd
```
