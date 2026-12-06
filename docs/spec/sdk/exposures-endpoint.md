# Exposures endpoint: `POST /api/sdk/exposures` (redeem Exposure Tickets, batched)

The write half of the ADR-0048 decoupling. A payload-backed client reports that an Entity actually
encountered its assigned Variant by **redeeming the Exposure Ticket** that
[`evaluate-all`](./evaluate-all-endpoint.md) issued for that Flag. The Worker verifies the ticket and
tries to reserve its canonical Exposure at the Assignment writer. The writer delivers the winning
payload using the same Exposure fields as inline `evaluate` ([exposure-accessor.md](./exposure-accessor.md)).
Every Exposure-relevant field is derived from the **verified ticket**, never from client assertion:
a client cannot claim a Variant it was not assigned.

## Exposure Ticket

An opaque string minted by the Evaluation Worker during `evaluate-all`, only for fresh live-Run
assignments. Structure (server-internal; clients must treat it as opaque):

```
encoded = base64url(payload)
ExposureTicket = encoded + "." + base64url(HMAC-SHA256(encoded, ticketKey))

payload {
  app_id, environment_id, experiment_id, run_id, flag_key,
  variant:            string      -- Variant NAME (immutable arm label), never the value
  id_type:            string
  targeting_key_hash: string      -- derived server-side; the raw Targeting Key is never in a ticket
  entity_family_hash: string      -- stable Entity family pseudonym
  identity_version:   string      -- identity generation used for reset fencing
  issued_at:          timestamp   -- UTC; server clock
}
```

- **Stateless**: verification recomputes the MAC — no lookup, no per-ticket storage (ADR-0048).
- **TTL**: a ticket older than **24 hours** is rejected `EXPOSURE_TICKET_EXPIRED`. The client's
  remediation is a fresh `evaluate-all` (revalidation would have replaced it long before).
- **Key rotation**: the Worker verifies against the current and the immediately previous
  `ticketKey`, so routine rotation never invalidates in-flight tickets (same rotation posture as
  ADR-0044). The key is a Worker secret; it never reaches clients, D1, or Tinybird.
- **Not a secret, not a credential**: tickets ride inside Precomputed Evaluations, including ones
  serialized into public HTML for bootstrap. Possession only enables reporting the one Exposure the
  server already resolved; a scraped or replayed ticket at worst re-appends a raw row that
  collapses to the existing first touch (ADR-0005; see Integrity).

## Endpoint

```
POST /api/sdk/exposures
Authorization: Bearer <clientKey | apiKey>   -- Client Key is the primary caller (browser SDK)
Content-Type: application/json
```

Environment and `app_id` authority come from the credential, exactly as on
[evaluate-all-endpoint.md](./evaluate-all-endpoint.md). The credential's `(app_id, environment_id)`
must match the ticket's — a ticket redeemed under a different tenant's credential is rejected
`EXPOSURE_TICKET_INVALID` (cross-tenant redemption is structurally impossible).

## Batch envelope

Mirrors the Web Event batch contract (`packages/sdk/CONTEXT.md`) deliberately — one envelope
discipline for both public batch-ingest surfaces:

```
ExposureBatchRequest {
  exposures: [                       -- non-empty; max 25 items; max 32 KiB UTF-8 JSON body
    {
      exposureId:      string        -- SDK-minted stable UUID per logical first read; reused on retry
      exposureTicket:  string        -- the opaque ticket being redeemed
      clientTimestamp: timestamp     -- client-fired time; diagnostics only (clock skew expected)
    }
  ]
}
```

- Batch-level auth or structural failures (bad credential, malformed envelope, over-cap) reject the
  **whole request** loudly — an over-cap batch is never silently truncated; the SDK splits batches
  client-side.
- After the batch gates pass, each item is **accepted, deduplicated, or rejected independently** by
  `exposureId`; an invalid item does not block valid siblings.
- The SDK reuses the client `exposureId` to correlate an unacknowledged item with its response.
  Each signed Ticket determines its own delivery identity, including when two Tickets carry the
  same client ID. A legacy claim-backed Worker can return `EVENT_ID_CONFLICT` for that case.
  Application code never manages these IDs. For an application-managed `evaluate` retry, the application instead supplies
  and reuses an `idempotencyKey`.

### Response

```
ExposureBatchResponse {
  results: [                         -- same order as the request items
    { exposureId: string, status: 'accepted' | 'deduplicated' | 'rejected' | 'suppressed',
      code: ErrorCode | null }       -- non-null only when status = 'rejected'
  ]
}
```

`accepted` confirms the winning Ticket's Exposure reached the queue. A replay of the same
signed Ticket also returns `accepted`, including under a different client `exposureId`.
Clients can still receive the legacy `deduplicated` status during rollout. A competing Assignment
or deletion cutoff returns `suppressed` and the SDK drops the item.

## Redemption semantics

1. Verify the MAC, TTL, credential scope, and App identity generation.
2. Hash the signed Ticket with SHA-256 to derive the event ID. Keep the client `exposureId` for
   response correlation.
3. Reserve the Entity's first Exposure in the Experiment with the signed Run and Variant.
4. Validate the stored Exposure against the frozen Run and charge server-owned admission.
5. Await one send to the Exposure's queue shard. Confirm the reservation and schedule its KV projection.

A failed handoff leaves the original reservation pending and returns `SERVICE_UNAVAILABLE` for
that item. The writer can retry the same payload from its alarm. A replay of a confirmed Ticket
returns `accepted` without a second send. A forged, out-of-scope, or expired Ticket is rejected
before reservation.

During a rolling deployment, an older Worker can still return claim-store faults. These use the
existing SDK retry rules.

| Fault class                                                                                                                                           | Code                    | SDK behavior                                                |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- | ----------------------------------------------------------- |
| Transient, including an Ingest-write failure, a Durable Object transport failure, or a platform response such as 408 / 425 / 429                      | `SERVICE_UNAVAILABLE`   | Retain the item and retry with the same client Exposure ID. |
| Deterministic claim fault, including invalid `parseClaimOutcome` or `parseAcknowledgeOutcome` responses, or HTTP 400 / 404 / 409 from the claim store | `INTERNAL_SERVER_ERROR` | Log and drop without retrying.                              |

Holdover replays and non-live-Run resolutions never had tickets, so no redemption path exists
for them — the no-new-Exposure invariants of
[assignment-store-integration.md](./assignment-store-integration.md) hold structurally.

## Integrity properties (the attack-test contract)

These are the proofs the implementing slice must write, verbatim:

1. **Forgery**: a syntactically valid item whose ticket was not minted by the Worker (wrong MAC, or
   any payload field altered — Variant name, Run, Targeting Key hash) is rejected
   `EXPOSURE_TICKET_INVALID`. There is no code path from client-supplied fields to an Exposure row.
2. **Cross-tenant**: a valid App-B credential redeeming an App-A ticket is rejected; no row appends.
3. **Replay**: both the original client `exposureId` and a fresh client `exposureId` return
   `accepted` for the same confirmed Ticket. The signed Ticket has one stable event ID and
   first-touch analysis tolerates physical duplicates from ambiguous Queue acknowledgments.
4. **Expiry**: an expired ticket is rejected loud, never silently dropped.
5. **No amplification**: max 25 items / 32 KiB per request; current per-key application rate limits
   apply as on every Client Key surface. The paid per-credential WAF header counter remains
   target-state debt (ADR-0034, ADR-0040 posture: fail closed on malformed identity, origin, and rate
   violations).

## Billing

Zero. Redemption is an Exposure side effect and "Exposure side effects consume zero extra"
(ADR-0033). The Evaluations were billed when `evaluate-all` resolved them.

## Error codes

Two additions to the canonical registry
([contracts/error-responses.md](../contracts/error-responses.md)):

| `code`                    | details                                       | Meaning                                                |
| ------------------------- | --------------------------------------------- | ------------------------------------------------------ |
| `EXPOSURE_TICKET_INVALID` | `{ exposureId: string }`                      | MAC/tenant/shape verification failed; not retryable    |
| `EXPOSURE_TICKET_EXPIRED` | `{ exposureId: string, issuedAt: timestamp }` | Ticket older than TTL; refetch Precomputed Evaluations |

Batch-level errors reuse the existing codes (`UNAUTHORIZED`, `CREDENTIAL_REVOKED`,
`ORIGIN_NOT_ALLOWED`, `VALIDATION_ERROR`, `RATE_LIMITED`, `SERVICE_UNAVAILABLE`).
Queue, admission, and winner-delivery failures use the retryable per-item `SERVICE_UNAVAILABLE`.

## Seam contract

- **Port:** `redeemExposures(credential, items) -> per-item results`. The writer confirms the
  winning Exposure handoff before the item succeeds. Its alarm publishes the confirmed Assignment to KV.
- **Left side:** the browser client's exposure queue ([browser-client.md](./browser-client.md));
  any SDK holding redeemable tickets
- **Right side:** Evaluation Worker (owner of the Exposure pipeline seam and Assignment Store
  orchestration — this route lives beside `evaluate`, not in Event Ingest, which owns only the
  strictly-defined Metric/Web Event families, ADR-0039/ADR-0042)
- **Failure contract:** batch gate failure → whole-request error envelope, zero rows; item
  failure → per-item `rejected` + code, siblings unaffected; transient item rejection
  (`SERVICE_UNAVAILABLE`) → SDK retries with the same `exposureId`; deterministic item
  rejection → SDK drops after a loud log; deletion cutoff or a conflicting Assignment winner
  → per-item `suppressed` (ADR-0036)

## Sources

- [ADR-0048](../../adr/0048-precomputed-evaluations-decouple-resolution-from-exposure-via-exposure-tickets.md) — tickets, redemption, deferred commit
- [ADR-0005](../../adr/0005-exposure-dedup-first-touch-pipeline-authoritative.md), [ADR-0010](../../adr/0010-exposure-pipeline-is-a-raw-append-only-log-deduped-at-query-time.md), [ADR-0034](../../adr/0034-edge-abuse-controls-are-a-cloudflare-enforced-product-contract.md), [ADR-0040](../../adr/0040-client-keys-can-write-public-event-ingest.md), [ADR-0044](../../adr/0044-entity-pseudonyms-remain-stable-under-routine-key-rotation.md)
- [exposure-accessor.md](./exposure-accessor.md) — canonical Exposure payload (pipeline-owned)
- [assignment-store-integration.md](./assignment-store-integration.md) — the write path this defers
