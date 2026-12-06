# Per-Environment live-update DO: fan-out, write-through, delta-nudge

One Durable Object per `(App, Environment)` serializes config writes and fans out delta-nudge
signals to subscribed control-panel clients and Evaluation Worker isolates.

## DO identity and isolation

- DO name: `getByName(appId + ":" + environmentId)`
- A connection authenticated to `(App X, Environment Y)` can attach only to `DO(X:Y)`. This
  extends the App and Environment isolation boundary (ADR-0018/0027) to the live-update channel.

## Transport: Hibernating WebSocket (ADR-0019)

WebSocket with DO Hibernation API. While the WebSocket is idle, the DO evicts from memory and
billable Duration (GB-s) stops accruing. The edge holds the socket and re-wakes the DO on the
next message. SSE was rejected because SSE has no DO hibernation — it keeps the DO resident and
billing for the full connection duration.

## Write-through-the-DO

The Config Store serializes Flag Configuration writes. It commits D1, writes the per-Flag
projections, and then publishes the immutable Evaluation snapshot to SQLite and KV. A versioned
Evaluation nudge follows successful snapshot publication. See the
[Config Store write contract](./config-store.md#config-write-failure-contract).

## Broadcast payload (delta-nudge shape)

```
DeltaNudge {
  type:    'config.changed'
  entity:  'flag' | 'experiment' | 'run' | 'segment'
  id:      string
  version: number
  deleted?: true
}
```

`version` is the entity version. Control Panel invalidates the corresponding TanStack Query
cache key and refetches. The Evaluation Worker uses the internal `/evaluation-live` upgrade with
a `splitch-environment-version` response header. Each nudge on that socket adds the required
`environmentVersion` field. A missing or malformed version fails the new subscription.

## Reconnect recovery

The versioned handshake runs in the writer's queue so publication cannot land between reading
the version and attaching the socket. An upgrade never enumerates existing sockets. Panel upgrades
schedule the next session check using the connecting session's expiry. The alarm revalidates
attached Panel sessions.

### The pin window: an open socket is not a live socket

Evaluation pins the upgrade's I/O context with
[`ctx.waitUntil`](https://developers.cloudflare.com/workers/runtime-apis/context/#waituntil).
The platform can cancel that context after 30 seconds without a close event. Evaluation re-pins
on demand after 25 seconds, compares the new handshake version with its cached snapshot, and
keeps an unchanged version. Reconnects share one upgrade per subscription and back off with
jitter. While the socket is unavailable, active requests share a version poll at most once per
second. The Panel still invalidates and refetches on reconnect.

## Scope

Live-update DO covers **config/operational state only** — Flag edits, Experiment edits, Run state
transitions (draft → running → ended), enabled/disabled toggles. It does **not** cover live
experiment statistics (Exposure counts, p-values, CIs) — those live in Tinybird and are a separate
mechanism.

## Failure contract

Evaluation fails loud when it cannot confirm a current version or obtain the announced snapshot.
The [five-second propagation contract](./config-store.md#five-second-evaluation-propagation-contract)
defines the `STALE` result and breach signal. WebSocket clients receive version notices and fetch
configuration through their existing read paths.

## Sources

- [../../adr/0019-control-plane-live-updates-over-hibernating-websocket-delta-nudge-tanstack-query-store.md](../../adr/0019-control-plane-live-updates-over-hibernating-websocket-delta-nudge-tanstack-query-store.md)
- [../../adr/0017-all-cloudflare-stack-workers-serving-and-control-tinybird-analytics.md](../../adr/0017-all-cloudflare-stack-workers-serving-and-control-tinybird-analytics.md)
- [../../adr/0018-identity-and-operational-state-in-d1-hot-validation-in-kv-audit-in-tinybird.md](../../adr/0018-identity-and-operational-state-in-d1-hot-validation-in-kv-audit-in-tinybird.md)
- [../../architecture/frontend-architecture.md](../../architecture/frontend-architecture.md)
