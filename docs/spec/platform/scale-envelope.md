# Scale envelope: design target, request budgets, measurement, and rollout

The capacity Splitch is built to and how we prove it. The workstreams that reach it live in
[data-plane-scale.md](./data-plane-scale.md) and
[analysis-and-control-plane-scale.md](./analysis-and-control-plane-scale.md).

This target supersedes the 2026-10-15 deferral of capacity certification (SPL-162) and the
cancelled burst-topology program (SPL-654 to SPL-661). The ADRs below record the decisions that
deferral left open.

## Design target

| Dimension                         | Target                                                 |
| --------------------------------- | ------------------------------------------------------ |
| One Environment, sustained        | 5,000 Evaluation requests per second                   |
| Platform, sustained               | 50,000 Evaluation requests per second                  |
| Edge-warm latency, `evaluate`     | p50 under 20 ms, p99 under 100 ms                      |
| One credential                    | Up to 10,000 rps by tier                               |
| Customer deploy                   | 5,000 server SDK instances start within 60 s, no `5xx` |
| Run size                          | 1M exposed Entities render Results in under 3 s        |
| Organization in the Control Panel | 200 concurrent viewers plus one Flag edit per second   |

The analysis and control-plane rows apply to their own specs.

## Request budgets

A warm `evaluate` or `evaluate-all` request may perform:

- zero D1 queries and zero Durable Object calls;
- at most two Workers KV reads (credential and holdover projection), each memoized where its
  section allows;
- one Rate Limiting binding call for the credential, plus one for admission when it exposes;
- one Queue `send` when it exposes;
- on first touch of an Experiment-backed Flag, per-Entity holdover reservation and coalesced KV
  publication under the App inventory's shared readers-writer lock ([ADR-0064](../../adr/0064-assignment-store-is-app-scoped-with-one-writer-per-entity.md)).

Cold paths have their own budgets. A cold isolate makes one identity lease read and one snapshot
read per `(App, Environment)`. A Flag edit makes one snapshot build. No single Durable Object
serves more than 200 requests per second at the design target.

## Measurement

- A load harness under `scripts/load/` drives `evaluate`, `evaluate-all`, `verify`, Exposure
  redemption, and server SDK snapshot sync. It runs against local workerd in CI-sized form and
  against shared preview on maintainer intent.
- For each run, it reads Cloudflare GraphQL Analytics for: requests per Durable Object instance,
  D1 queries per second, open sockets per Config Store object, and queue backlog and age. It
  reports them beside client-side latency percentiles.
- Sentry SDK traces sample at 0.10 in production (SPL-825). Evaluation and Event Ingest lower
  Cloudflare Workers Observability trace and log head sampling to 0.05 in production. Errors are
  captured at 100%. Traces reach Sentry through one path.

## Rollout

- Production Workers deploy with `wrangler versions upload`, then a gradual `wrangler versions
deploy` at 10%, 50%, and 100%. The error rate and p99 are checked against the previous version
  between steps.
- A breached check rolls back to the previous version automatically and fails the workflow.
- A release that adds a Durable Object migration cannot deploy gradually. Cloudflare does not
  support that, so it deploys all at once with roll-forward-only.
- Control Plane deploys before Evaluation whenever a release changes a cross-Worker contract.

## Done

- [ ] One Environment sustains 5,000 `evaluate` rps for 15 minutes on shared preview with under
      0.1% non-`2xx`. Edge-warm p50 is under 20 ms and p99 under 100 ms, measured from three
      continents.
- [ ] At that load, steady-state Evaluation makes zero D1 queries, and no Durable Object exceeds
      200 rps.
- [ ] A Control Plane deploy during the load test leaves the Evaluation error rate and p99
      unchanged.
- [ ] 5,000 simulated server SDK instances starting within 60 seconds produce no `5xx`.
- [ ] Flushed usage counts match served counts within 0.01% over the 15-minute run.
- [ ] The analysis and control-plane Done items in
      [analysis-and-control-plane-scale.md](./analysis-and-control-plane-scale.md#done) pass.
- [ ] Tinybird has confirmed workspace ingest capacity for 50,000 Exposure rows per second.

## Sources

- [ADR-0067](../../adr/0067-evaluation-reads-immutable-versioned-environment-snapshots.md)
- [ADR-0068](../../adr/0068-app-identity-leases-refresh-ahead-of-expiry.md)
- [ADR-0069](../../adr/0069-evaluation-usage-is-metered-in-aggregate.md)
- [ADR-0070](../../adr/0070-exposures-take-one-queue-send-and-dedup-downstream.md)
- [ADR-0071](../../adr/0071-server-sdks-evaluate-locally-from-the-environment-snapshot.md)
- [Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits/)
- [Gradual deployments](https://developers.cloudflare.com/workers/configuration/versions-and-deployments/gradual-deployments/)
