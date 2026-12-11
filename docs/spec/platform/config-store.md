# Config store: draft/live config, liveRunId, and write failure contract

D1 is authoritative for authored configuration. The Config Store Durable Object publishes an
[immutable Environment snapshot](../sdk/convex-component.md#configuration-snapshot) for Evaluation.
It also maintains the per-Flag KV projections used by Control Plane and compatibility readers.

## Environment snapshots

The Evaluation snapshot uses `config:snapshot:{appId}:{environmentId}:{environmentVersion}` in
`CONFIG_STORE`. It contains the complete Flag inventory and the controlling Experiments and
live Runs, including their Run numbers. Readers accept earlier snapshots without Run numbers.
The version is the scoped D1 `environments.config_version`. The snapshot builder
checks that the version holds across its D1 reads. The Config Store keeps the latest bytes in
SQLite chunks of at most 1 MiB and removes superseded KV keys after one hour. The snapshot
limit is 20 MiB of UTF-8 JSON. Before a configuration write, the Control Plane measures the
serialized candidate Environment snapshot. A write that increases an already oversized snapshot
is refused. Writes that preserve or reduce its size can commit, with publication pending until
the snapshot fits. Each Flag reserves the width of
`"enabled":false` so a kill-switch disable can commit at capacity. The limit applies to direct and
Approval-applied changes, including catalog writes, Segment Conditions, and Run Start. A size refusal
precedes the configuration write and its accompanying audit or delivery rows. Temporary
Environment Sync applies the same guard to each Flag Configuration in its existing retryable
copy operation. App-level preflights load the shared Flag, Variant, and Segment catalog once and
measure one Environment at a time. These bounds fit within the
[Durable Object SQL limits](https://developers.cloudflare.com/durable-objects/platform/limits/)
and the [Workers KV value limit](https://developers.cloudflare.com/kv/platform/limits/).

Environment provisioning and Temporary Environment Sync still update each per-Flag projection.
They request the latest snapshot and announce its revision after the batch. A durable alarm can
announce intermediate revisions during a long batch and recovers an interrupted publication.
A delayed final publication leaves each applied Flag and the Sync result intact. A refusal at an unchanged D1 revision keeps the
current snapshot and its subscriptions. Failed rebuilds back off from one second to one
minute. Expired KV keys continue to retire during a rebuild outage.

After a D1 Time Travel restore, compare the restored Environment's `config_version` with
the last version in the Config Store or the retained KV version keys. With writes paused for
the restore, advance the restored Environment to a revision above the highest issued version.
Read the resulting version through the Config Store, verify its Flag Configuration against
the restored D1 data, and confirm Evaluation serves it before reopening writes. Reusing a
version risks serving pre-restore bytes from an isolate or KV.

Single-Flag Evaluation, Verify, evaluate-all, and OFREP pin one snapshot per request. The Provider
shares one load per App, Environment, and version. It checks the isolate cache, then Workers KV.
When KV returns a miss, the Provider requests that version from the Config Store. The DO serves
its durable copy and repairs the KV key, with a one-second retry window for repeated repairs of
the same key. This recovery uses SQLite and KV. The first handshake or version poll for an
Environment without a durable snapshot bootstraps it from committed D1 rows. When a durable
snapshot exists, the Config Store checks the D1 version at most once per second across
handshakes and version polls. A mismatch recovers a commit whose publication was interrupted.

Permanent Environment deletion enqueues scoped cleanup in the D1 transaction, including
App deletion and the demo reaper. The Config Store fences the deleted scope and removes the
current and superseded KV keys and SQLite chunks. The minute sweep retries unfinished work.
Temporary Environment teardown fences the expired scope before removing its projections.
App identity reset advances the Environment version, purges its snapshots, and keeps the
read model fenced until reset release.
Shared-preview reset preserves pending cleanup until the minute sweep finishes. It seeds
new versions for the smoke Environments, whose fixture IDs are reused across resets.

## Draft vs live config

A newly created Experiment is a draft with no live Run. The draft holds all pending
assignment-affecting edits (salt, allocation, Variant set, Targeting/Segment, Targeting Key,
Activation Metric). The live Run's config remains unchanged at the edge until Start.

**Start** is the one action that:

1. Ends the current live Run (sets `ended_at`).
2. Creates Run N+1 carrying all batched draft changes.
3. Writes the new `liveRunId` into `AppFlagConfig` and creates active Convex installation delivery
   rows in the same D1 transaction.
4. Projects `AppFlagConfig` into KV.
5. Broadcasts a delta-nudge from the per-Environment DO. The successful request wakes due
   integration coordinators for the App; the minute sweep recovers dropped wakes.

N draft edits = **one** sample reset (one new Run), never N.

## Edit taxonomy and their config-write behavior

| Edit type                                                                                         | Drafts?                    | Opens new Run?                | KV update?       |
| ------------------------------------------------------------------------------------------------- | -------------------------- | ----------------------------- | ---------------- |
| Assignment-affecting (salt, allocation, Variant set, Targeting, Targeting Key, Activation Metric) | Yes — accumulates on draft | On Start only                 | On Start         |
| Measurement edit (Metric defs, Conversion Window, Guardrail config)                               | No — applies in place      | No — recomputes over live Run | Yes, immediately |
| Non-material edit (description, owner, tags)                                                      | No — applies in place      | No                            | Yes, immediately |

The Activation Metric is an assignment-affecting edit because it re-anchors the
Conversion Window retroactively, redefining the analysis population's entry timestamp. It is frozen
per Run.

## Config write path (the no separate-copy invariant)

```
Worker validates input
  → calls DO(appId, environmentId).write(configDelta)
    → DO validates invariants and records publication intent
    → DO checks the size of the proposed Environment snapshot
    → D1 commits config and delivery rows
    → DO projects per-Flag configuration and sends compatibility nudges
    → DO persists the new Environment snapshot in SQLite and publishes it to KV
    → DO sends the versioned Evaluation nudge
    → request wakes due per-Environment integration coordinators
  → Worker returns the updated Flag Configuration
```

The Evaluation nudge follows the durable snapshot and its KV publication. A rejected D1
commit produces no projection or nudge.

Flag creation and Run Start commit outside the Environment writer. Their D1 batches enqueue
publication at the committed Environment version. Before creating a Flag, the Worker arms the
existing alarm on each Environment writer that has started publishing. The commit verifies those
writers and their deadline. If another Environment starts publishing during preflight, the Worker
retries with that writer included. A cold writer that starts after commit reads the committed
version on its first handshake. An armed writer checks the D1 version each second during the
bounded preflight window, so a request that stops after commit can still notify existing sockets.

Direct and Approval-applied Run Start pre-arm the target writer and record the affected Experiment. Before publishing a
version that includes the Start, the writer completes the separate Activation projection for that
Experiment, including the bindings for its retained Runs. A newer Start supersedes the pending
version for the same Experiment. The writer acknowledges only work covered by the version it
published. The minute sweep visits a bounded page of due D1 work and wakes those writers even
when their original requests are gone.

## Config write failure contract

- Once D1, the per-Flag KV projection, and the compatibility nudge succeed, the write returns
  the updated Flag Configuration even if Environment snapshot publication is durably queued for
  retry. The Config Store logs the deferred publication with the App, Environment, and fault.
- If D1 commits and the Environment snapshot cannot publish, the Config Store retires the
  versioned sockets. Reconnect, version polling, or the DO alarm resumes publication. Failed
  builds retain a durable rebuild marker. Failed KV writes after a durable snapshot commit
  retry the stored bytes.
- A Control Plane per-Flag projection miss uses its existing D1 repair path. Existing
  Evaluation Workers can use the per-Flag read RPC during rollout. It returns a Run only after
  any pending Activation publication succeeds.
- Convex delivery retries independently from its durable delivery row. Installation health
  surfaces the latest bounded `DeliveryErrorEnvelope`.

Apply D1 migrations 0050 through 0052 before the Worker rollout.
Deploy the Control Plane Worker to 100% with `wrangler deploy` before deploying Evaluation.
Flag Create and Run Start require the new publication RPC on every Config Store writer.
A gradual Control Plane rollout can route these calls to a writer on the previous version.
New Evaluation Workers require a valid Environment version in the upgrade response.
Existing Environments bootstrap lazily. Old Evaluation Workers and Control Panel clients
keep their original nudge contract.

## Five-second Evaluation propagation contract

The subscription handshake and each Evaluation nudge report the Environment version. A reconnect
with the same version reuses the isolate cache. During an outage, a subscription shares one DO
version poll per second at most. A request that observes a newer version requires that version
or a later announcement before it resolves configuration. An unavailable announced snapshot
produces `STALE`. At five seconds from the announcement, Evaluation emits
`flag_config_propagation_breach` with the App, Environment, announced and last served versions,
and elapsed time. Warm requests inside the socket pin window make no D1 or configuration DO
calls.

The Assignment Store's separate holdover projection retains its approximately 60-second
propagation window (ADR-0009).

## Sources

- [../../adr/0017-all-cloudflare-stack-workers-serving-and-control-tinybird-analytics.md](../../adr/0017-all-cloudflare-stack-workers-serving-and-control-tinybird-analytics.md)
- [../../adr/0018-identity-and-operational-state-in-d1-hot-validation-in-kv-audit-in-tinybird.md](../../adr/0018-identity-and-operational-state-in-d1-hot-validation-in-kv-audit-in-tinybird.md)
- [../../adr/0019-control-plane-live-updates-over-hibernating-websocket-delta-nudge-tanstack-query-store.md](../../adr/0019-control-plane-live-updates-over-hibernating-websocket-delta-nudge-tanstack-query-store.md)
- [../../adr/0027-environment-is-a-first-class-axis-under-app.md](../../adr/0027-environment-is-a-first-class-axis-under-app.md)
- [../sdk/convex-integration-api.md](../sdk/convex-integration-api.md)
