# App identity leases last 60 seconds and refresh ahead of expiry

**Status:** accepted. Amends [ADR-0057](./0057-evaluation-hot-path-uses-identity-leases-and-a-usage-outbox.md)
decision 1.

## Context

ADR-0057 gave each data-plane isolate a 10-second App identity lease from the App's
`app-identity:${appId}` coordinator. A request that finds the lease expired waits for a fresh read
from one object that may sit on another continent. In production, from 2026-10-12 to 2026-10-26,
identity admission in `POST /api/sdk/verify` took 514 ms at p50 and 1.18 s at p99. A full redeploy
also sends every new isolate to that one object within seconds.

## Decision

1. **Lease length is 60 seconds.** The authority still persists the latest lease deadline, and a
   destructive reset still waits in its exclusive section for that deadline before purge begins.
2. **Refresh ahead.** When 30 seconds or less remain, the next request starts one background
   refresh for that App in that isolate and is served from the still-valid lease. An isolate never
   serves from an expired lease. Without a valid lease, the request waits for the authority, as
   today.
3. **Data-plane credentials are memoized per isolate for 5 seconds,** including the revocation
   marker. This adds at most 5 seconds to revocation propagation, on top of Workers KV's existing
   cross-location delay.
4. **Final generation validation stays.** Each request still validates its admitted generation
   against the isolate's current lease before it returns work.

## Considered options

- **Stale-while-revalidate past expiry.** Rejected. It lets an isolate keep serving after the
  reset's deadline, which breaks the reset guarantee.
- **Keep 10 seconds and only refresh ahead.** Rejected. It still sends one authority read per App
  per isolate every few seconds, and the redeploy herd stays the same size.
- **Workers KV read model for identity.** Rejected again for the ADR-0057 reason: KV cannot fence a
  reset.

## Consequences

- A compromised-key reset can wait up to 60 seconds before purge begins, up from 10. The reset
  response and the privacy spec state the new bound.
- Rolling the Control Plane back below this version needs a 60-second drain before any App identity
  reset.
- Warm requests make no identity or credential round trip. The authority sees about one read per
  App per isolate every 30 seconds.

## Sources

- [ADR-0032](./0032-privacy-data-lifecycle-is-an-enforced-product-contract.md)
- [ADR-0057](./0057-evaluation-hot-path-uses-identity-leases-and-a-usage-outbox.md)
- [Data-plane scale spec](../spec/platform/data-plane-scale.md#identity-and-credential-reads)
- [How Workers KV works](https://developers.cloudflare.com/kv/concepts/how-kv-works/)
