# Server SDKs evaluate locally from the Environment snapshot

**Status:** accepted. Extends the local-evaluation pattern of
[ADR-0049](./0049-convex-local-evaluation-uses-nudge-pull-sync-and-transactional-exposure-delivery.md)
and [ADR-0050](./0050-cloudflare-workers-use-a-customer-owned-durable-integration-worker.md) to the
general server SDK.

## Context

Every server-side Evaluation is one request to the Splitch edge (`packages/sdk/src/client.ts`). A
customer that deploys 5,000 server instances turns each request it serves into one or more remote
Evaluations. LaunchDarkly, Statsig, and GrowthBook all evaluate in the server process from a synced
ruleset. Splitch already does this for Convex and Cloudflare Workers.

## Decision

1. **Snapshot sync.** A server SDK constructed with an API Key fetches the `ConfigSnapshot` contract
   from `GET /api/sdk/snapshot` with `If-None-Match`. The Evaluation Worker serves this route from
   the versioned Environment snapshot (ADR-0067) and answers `304` from the isolate's current
   version, with no D1 read. The SDK revalidates every 5 seconds with ±20% jitter.
2. **In-process evaluation.** The SDK evaluates through `@splitch/evaluation-core`. Shared golden
   vectors prove it returns what the Evaluation Worker returns for the same snapshot and context.
3. **Holdover.** For Experiment-backed Flags, the SDK reads the Entity's held Assignments once per
   `(Entity, snapshot version)` from `POST /api/sdk/holdover`, an edge read of the ADR-0009 KV
   projection. It keeps them in a bounded in-process cache and records its own first touches there.
4. **Exposures.** The SDK batches Exposures to `POST /api/sdk/local-exposures`, the server Exposure
   handler that Convex and Cloudflare already use. Splitch recomputes each Variant against the
   immutable Run before accepting it.
5. **Fail loud on staleness.** With no successful revalidation for 60 seconds, a configurable bound,
   the SDK returns the caller's default with `reason: ERROR` and `errorCode: PROVIDER_NOT_READY`.
6. **Billing.** Local reads consume zero Evaluations, as ADR-0033 and ADR-0049 decision 7 already
   say. Snapshot, holdover, and Exposure requests are not billable Evaluations.

## Considered options

- **Stream configuration to every server instance.** Rejected for now. Thousands of instances per
  Environment would hold sockets on one Config Store object. Polling a `304` from edge memory costs
  less, and fits within the five-second propagation contract plus one poll interval.
- **Local evaluation without holdover.** Rejected. It breaks sticky experience across a Run boundary
  (ADR-0006).

## Consequences

- A customer deploy of N instances costs N snapshot fetches, not N times their request volume.
- Customers that move server traffic to local evaluation stop paying for those Evaluations. This
  changes revenue per customer, and pricing has to account for it.
- A committed change reaches a local SDK within the five-second edge contract plus one poll
  interval, about 11 seconds at worst with defaults.

## Sources

- [ADR-0006](./0006-run-boundary-sticky-experience-counted-in-old-run.md)
- [ADR-0009](./0009-assignment-store-substrate-kv-read-do-write.md)
- [ADR-0033](./0033-v1-billing-is-an-organization-scoped-evaluation-quota.md)
- [Data-plane scale spec](../spec/platform/data-plane-scale.md#server-local-evaluation)
- [LaunchDarkly server-side SDKs](https://launchdarkly.com/docs/sdk/concepts/client-side-server-side)
- [Statsig server SDKs](https://docs.statsig.com/server/introduction)
