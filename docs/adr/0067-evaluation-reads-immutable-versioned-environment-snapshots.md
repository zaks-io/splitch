# Evaluation reads immutable, version-addressed Environment snapshots

**Status:** accepted

## Context

A warm Evaluation isolate reads Flag Configuration through the per-Environment
`ConfigStoreDurableObject`, which rebuilds the Flag from D1 with about five queries on every call
(`buildEvaluationSnapshotFromD1`). Every 25-second re-pin of the live-update socket wipes the
isolate's whole Environment cache, so steady traffic keeps returning to one object and one shared
production D1 database. In production, from 2026-10-12 to 2026-10-26, the Flag Configuration read
in `POST /api/sdk/verify` took 466 ms at p50 and 3.2 s at p99. D1 serializes queries for every
tenant, so this path caps the whole platform near 1,000 queries per second.

## Decision

1. **One immutable snapshot per committed Environment version.** After the D1 commit and before
   any broadcast, the Config Store DO builds the complete Environment snapshot once and writes it to
   Workers KV under `config:snapshot:{appId}:{environmentId}:{environmentVersion}`. It also keeps
   the latest snapshot in its own SQLite storage in bounded chunks (to support payloads up to the
   20 MiB cap). The key never changes after it is written. The snapshot uses the existing
   `ConfigSnapshot` contract, so Evaluation isolates and local-evaluation SDKs read one shape. Its
   Flag list is the inventory for bulk evaluation, so discovery never lists KV.
2. **Isolates serve by version.** An isolate holds at most the current and previous snapshot per
   `(App, Environment)` in memory and serves a Flag only from a snapshot whose version is at least
   the latest announced version. The `DeltaNudge` and the subscribe handshake carry the current
   version. A re-pin compares versions and keeps the cache when nothing moved.
3. **Miss path never touches D1.** A KV miss for an announced version, including KV's cross-location
   propagation delay, asks the Config Store DO for that version. The DO answers from its own storage
   and rewrites the KV key when it is missing. Concurrent misses in one isolate share one request.
4. **Freshness contract unchanged.** The five-second propagation contract and the fail-loud `STALE`
   rule stay. When the socket is unavailable, the isolate polls the DO for the current version at
   most once per second instead of reading Flag Configuration per request.
5. **Snapshot size is bounded.** Writes that grow a snapshot above 20 MiB are rejected before
   commit with an actionable error. Writes that preserve or reduce an already oversized snapshot
   can commit, and publication resumes once it fits. The publication cap stays below Workers KV's
   25 MiB value limit.

## Considered options

- **Keep per-Flag KV keys and read D1 on miss.** Rejected. It keeps D1 on the read path after every
  edit and every isolate start.
- **Cache with a TTL.** Rejected. A TTL either serves stale config or returns to the DO on a timer.
  Version addressing makes staleness impossible by construction.
- **Read replicas for D1.** Rejected for this path. Replication adds read capacity but keeps a
  database round trip on every cold read.

## Consequences

- Steady-state Evaluation performs zero D1 queries. D1 work per edit is one snapshot build.
- An edit costs one KV write per Environment version plus one KV read per isolate that serves it.
- Superseded snapshots are deleted by the DO after one hour. An isolate that still holds an older
  version is already failing `STALE`.
- `config-store.md` and `live-updates-do.md` change from "reconnect invalidates" to "reconnect
  compares versions". The Control Plane deploys before Evaluation, so a new Evaluation isolate never
  meets a Config Store that lacks the versioned snapshot.

## Sources

- [ADR-0017](./0017-all-cloudflare-stack-workers-serving-and-control-tinybird-analytics.md)
- [ADR-0019](./0019-control-plane-live-updates-over-hibernating-websocket-delta-nudge-tanstack-query-store.md)
- [ADR-0036](./0036-evaluation-is-fail-loud-no-silent-fallback-openfeature-resolution-details.md)
- [Data-plane scale spec](../spec/platform/data-plane-scale.md#flag-configuration-reads)
- [Workers KV limits](https://developers.cloudflare.com/kv/platform/limits/)
- [How Workers KV works](https://developers.cloudflare.com/kv/concepts/how-kv-works/)
