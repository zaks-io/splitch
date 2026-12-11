# Worker runtime: contract-mounted request guard

Status: implemented in `packages/worker-runtime` and used by the capability Workers.
Vocabulary follows [CONTEXT.md](../../../CONTEXT.md).

## Problem

Several Splitch Workers need the same HTTP edge behavior: request IDs, Zod parsing, principal
resolution, scope checks, rate-limit class selection, idempotency header handling, and
`ErrorResponse` rendering. If each Worker hand-writes that chain, the first implementation can ship
fast but the seams will drift: a new endpoint can have a Zod route definition yet miss scope checks,
use a different error status, or skip a rate-limit class.

`@splitch/contracts` already owns the authored route schemas. That route contract must also become
load-bearing at runtime.

## Decision

Add an internal package:

```
packages/worker-runtime/   @splitch/worker-runtime
```

`@splitch/worker-runtime` mounts route contracts from `@splitch/contracts` onto Hono apps through one
request guard. The package is shared plumbing, not a new capability boundary.

## Route contract metadata

Each route contract in `@splitch/contracts` carries:

| Field              | Meaning                                                                                                                 |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `id`               | Stable route identifier for tests, MCP/CLI derivation, and guard assertions                                             |
| `owner`            | Owning deploy unit: `control-plane-api`, `evaluation-api`, `event-ingest-api`, `analysis-api`, or `auth-api`            |
| `method`           | HTTP method                                                                                                             |
| `path`             | Canonical path template                                                                                                 |
| `input`            | Zod request schema for params, query, headers, and body                                                                 |
| `output`           | Zod success response schema                                                                                             |
| `auth`             | Auth requirement: public, control-plane token, Client Key, API Key, internal Worker, or mixed data-plane key            |
| `scopes`           | Required control-plane scopes, empty for public/data-plane routes                                                       |
| `rateLimit`        | Rate-limit class, such as `none`, `control-plane-actor`, `client-key`, `api-key`, or `anonymous-registration`           |
| `idempotency`      | `none`, `optional`, or `required`                                                                                       |
| `rawBodyByteLimit` | Optional raw UTF-8 byte cap. Mutating JSON routes get 32 KiB (public/data-plane) or 1 MiB (control-plane) when omitted. |
| `errors`           | Allowed `ErrorCode` values for the route                                                                                |

Contracts stay pure: schemas, metadata, inferred types, and route definitions only. They do not
import Hono app instances, repositories, Cloudflare bindings, or runtime helpers.

## Request guard

The registrar API is conceptually:

```typescript
createRegistrar(deps).mount(app, contract, handler);
```

`deps` contains Worker-local adapters:

- auth resolvers for the auth kinds the Worker actually mounts
- Cloudflare rate-limit bindings or edge-control helpers used by that Worker
- optional repository/data-access resolver owned by that Worker
- observability hooks and default response headers

The guard order is fixed for every mounted route:

1. Attach request ID and observability context.
2. Reject a body-bearing mutating request with `UNSUPPORTED_MEDIA_TYPE` (415)
   unless its normalized media type is `application/json`. Media-type parameters,
   such as `charset=utf-8`, are accepted. This check runs before body buffering,
   parsing, validation, authentication, or rate limiting. The Cloudflare edge
   delivers a body-less DELETE or POST as an empty, non-null stream, so a
   request with no `Content-Type` is instead rejected during step 3's bounded
   read, once its body proves non-empty and before JSON parsing; an unlabeled
   body over the byte limit gets the limit error first. Body-less mutations and
   GET/HEAD requests remain unaffected.
3. Enforce a raw-body byte limit before buffering or parsing JSON. Mutating
   routes use the contract's `rawBodyByteLimit` when present (including a
   smaller or larger explicit cap). Otherwise the registrar applies 32 KiB for
   untrusted/public/data-plane writes and 1 MiB for `control-plane-token`
   writes, so Flag Configuration bodies that are already schema-legal above
   32 KiB still parse. An oversized `Content-Length` is rejected without
   reading the body; an oversized chunked body stops during the stream. GET
   routes do not buffer a body. No mutating registrar route silently opts into
   an unbounded buffer.
4. Parse params, query, headers, and body with the route contract's Zod schemas.
5. Resolve the principal through the Worker-provided auth resolver.
6. Apply the route's rate-limit class. Missing or throwing rate-limit bindings fail closed for guarded routes.
7. Enforce scopes and `app_id` / `environment_id` co-scope where the contract requires them.
8. Validate idempotency headers for mutating routes. Durable idempotency claims remain in the owning data-access layer.
9. Call the route handler with parsed input and the resolved principal.
10. Render guard failures through the shared `ErrorResponse` shape and status map.

Rate limits run before scope checks so floods of unauthorized-but-authenticated requests are still
throttled. Route handlers do not render ad hoc guard errors and do not choose HTTP statuses for
shared error codes.

The Event Ingest Worker additionally owns a weighted Ingest Admission Gate after canonical event
validation and idempotency lookup but before new claims or queue publication. That gate charges
canonical row count and serialized bytes by `(app_id, environment_id, ingest_stream)`. It cannot use
the generic route `RateLimiter`, which runs before the request has canonical rows and exposes no
weighted cost or one strongly coordinated counter across Cloudflare locations. Event Ingest
implements the gate as one SQLite Durable Object per scope with atomic row and byte token buckets.
Both gates must pass; this capability-specific control and its binding stay in Event Ingest and do
not move queue or Tinybird ownership into `@splitch/worker-runtime`.

## What the runtime owns

- Hono path mounting from route contracts
- Zod request parsing at the HTTP edge
- Auth resolver dispatch and principal typing
- Scope and App/Environment co-scope enforcement
- Route-declared rate-limit class application
- Idempotency header validation and replay hook plumbing
- Shared `ErrorResponse` status mapping and JSON response helpers
- Request ID propagation and safe default headers (`X-Content-Type-Options: nosniff`,
  `Referrer-Policy: strict-origin-when-cross-origin`). The registrar always merges this
  baseline; the official `@splitch/worker-runtime` `wrapWorkerHandler` stamps it on
  every Worker fetch response. Hosted Workers may import the same-named wrapper from
  `@splitch/observability/worker`, which applies this baseline plus Sentry. The wrap
  gate proves that import binding; comments, strings, helpers, local functions, and
  shadowed names do not count. A proven wrapped value must remain immutable: writes,
  property mutation, reassignment, updates, and calls that can mutate or escape it fail
  closed. Factory calls are checked against supplied arguments, not an unused parameter
  default. Exported `WorkerEntrypoint` classes are discovered from the
  `cloudflare:workers` import binding through import aliases and export lists;
  unsupported exported fetch-bearing classes fail with their source location. Existing
  CORS, session, and redirect headers are never overwritten. Applied security headers
  take the unambiguously stronger value: a weaker
  `frame-ancestors` (including `https:`) is upgraded when a stronger policy is stamped.
  `Content-Security-Policy` is treated as a CSP3 policy list (comma-separated
  policies); each policy is upgraded so a comma cannot hide a weaker `frame-ancestors`
  from a later deny. `Referrer-Policy` uses a request-context partial order across
  same-origin, cross-origin, and downgrade requests; incomparable policies preserve the
  existing route choice. Duplicate `frame-ancestors` directives in one policy are
  collapsed to the strongest value. Unrelated CSP directives are preserved.
- Hosted production fetches enforce HTTPS in that same wrapper before Sentry or
  the app handler can inspect credentials or request bodies. Plaintext requests
  receive a method-preserving 308 redirect to the same URL over HTTPS. HTTPS
  responses receive `Strict-Transport-Security: max-age=31536000; includeSubDomains`.
  Served from the apex, it covers every `splitch.dev` hostname, all of which are
  HTTPS-only. Browser preload stays off. Local, PR CI, and shared-preview behavior does not change.
  Cloudflare's zone-level Always Use HTTPS control remains the primary edge
  redirect and must be enabled separately in production.

## Worker fault diagnostics

Worker fault reports use a fingerprint per Worker surface and fault code. Their `fault` detail
comes from the shared `serializeFault` helper before entering Sentry extras, breadcrumbs, or
Workers Logs. It emits validated error names, Drizzle placeholder SQL capped at 2,000 characters,
static D1 tokens and allowlisted diagnostic phrases, SQLite result-code names, and stack frames
verified against the complete original stack header. SQL is emitted only for an engine Error
whose isolated `constructor.name` is `DrizzleQueryError`, with its own string `query` and array
`params`; parameter entries are never read or emitted. Every other error message is withheld,
including top-level messages, parser excerpts, and interpolated customer values.

Frames require `Object.prototype.toString.call(error) === "[object Error]"` and a nonempty
message matching the complete stack header. Only the contiguous frame block immediately after
that header survives; concatenated causes and subsequent lines are dropped. Workerd disallows
`eval` and `new Function`, so eval-source frames cannot occur in production. A repository guard
forbids non-test source assignments to `.stack` and `Error.prepareStackTrace`. That guard, rather
than the serializer, prevents code from deliberately putting data in frame positions.

The helper isolates unreadable fields, traverses causes before aggregate members in depth-first
order, protects against cycles, and keeps the first 32 nodes within 8 KB of UTF-8 output. Fixed
markers identify unreadable fields, withheld stacks, truncation, and omitted errors. A serializer
failure returns a safe diagnostic instead of interrupting the fault reporter.

After reporting a background fault, scheduled, queue, and `waitUntil` paths signal failure with
a fresh Error containing only the fault code. They do not rethrow the caught error or attach a
cause or other data, because workerd's native exception records bypass fault serialization.

## What the runtime does not own

- Organization, App, Flag, Experiment, Run, Metric, or Segment invariants
- Provider resolution, Assignment Store reads/writes, Exposure creation, or Tinybird delivery
- D1, KV, Durable Object, Queue, or Tinybird bindings
- Repository query construction or transaction boundaries
- MCP protocol handling or tool derivation
- Control Panel SSR loaders or TanStack Query state
- Marketing routes

Handlers stay inside their owning capability Worker. The runtime wraps handlers; it does not become
a service layer.

## Worker participation

| Worker                   | Uses runtime for                                                                      | Keeps local                                                                            |
| ------------------------ | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Control Plane API Worker | management routes, scopes, idempotency, `ErrorResponse` rendering                     | D1/KV writes, run lifecycle, promotion, policy gates, audit writes                     |
| Evaluation Worker        | Client Key/API Key evaluate routes, API-Key-only peek, and dry-run control-plane auth | Provider reads, Assignment Store orchestration, Exposure creation                      |
| Event Ingest Worker      | event intake validation, internal auth, rate-limit/error shape                        | Queueing, sharded Durable Object dedup, Tinybird writes                                |
| Analysis Worker          | control-plane-authenticated result reads and Tinybird scope injection                 | Tinybird pipe calls, statistics/result interpretation, and per-Run attention summaries |
| Auth API Worker          | auth-door route validation, anonymous-registration edge checks                        | token issuance, token revocation, trusted IdP validation, provisional create           |
| MCP Worker               | not for MCP JSON-RPC transport; it calls the Control Plane SDK instead                | PRM/auth.md handshake, MCP registry, session transport                                 |

The MCP Worker can import `@splitch/contracts` for tool schemas and `@splitch/control-plane-sdk` for
calls, but it does not mount control-plane route contracts or bind domain D1/Tinybird stores.
Its `SESSION_STORE` KV and `MCP_SESSIONS` Durable Object own authentication and MCP transport state.

## Import rules

Dependency direction:

```
@splitch/contracts
        ^
@splitch/worker-runtime
        ^
capability Workers
```

`@splitch/worker-runtime` may import `@splitch/contracts`. `@splitch/contracts` must never import
`@splitch/worker-runtime`. Apps may import the runtime to mount their own routes, but apps still
must not import another app's source.

Dependency-cruiser enforces these rules in `.dependency-cruiser.cjs`:

- `worker-runtime-does-not-import-apps`: runtime helpers cannot import deploy units.
- `worker-runtime-does-not-own-storage`: runtime helpers cannot import D1 schema modules, Tinybird
  clients, Provider adapters, or capability-specific repositories.
- Capability-specific isolation rules should keep MCP, Control Panel, Marketing, Evaluation, Event
  Ingest, and Analysis from importing bindings or packages they do not own.

## Tests

The runtime package owns unit tests for guard behavior once, with fake auth resolvers and fake
rate-limit bindings:

- missing auth resolver fails at boot for a mounted route
- malformed input returns `VALIDATION_ERROR`
- an unsupported body media type returns `UNSUPPORTED_MEDIA_TYPE` before body parsing or authentication
- missing or throwing rate-limit binding fails closed for guarded routes
- insufficient scope returns the canonical error body and status
- idempotency header states match the route contract
- shared `ErrorCode` values map to one HTTP status table

Each capability Worker still tests its domain handlers and one happy-path mount smoke test. It should
not duplicate the full guard matrix per route.

## Done

- Specs name `@splitch/worker-runtime` before endpoint implementation starts.
- Route contracts are specified as runtime enforcement metadata, not documentation-only schemas.
- Capability Workers keep their trust and storage boundaries.
- Shared guard tests become the primary coverage surface for auth/scope/rate-limit/error behavior.

## Sources

- [contracts-and-validation.md](./contracts-and-validation.md)
- [monorepo-and-toolchain.md](./monorepo-and-toolchain.md)
- [multi-tenant-isolation.md](./multi-tenant-isolation.md)
- [../../architecture/system-architecture.md](../../architecture/system-architecture.md)
- [../../adr/0017-all-cloudflare-stack-workers-serving-and-control-tinybird-analytics.md](../../adr/0017-all-cloudflare-stack-workers-serving-and-control-tinybird-analytics.md)
- [../../adr/0025-zod-first-contract-hono-openapi-hc-client-derived-everywhere.md](../../adr/0025-zod-first-contract-hono-openapi-hc-client-derived-everywhere.md)
- [Cloudflare Always Use HTTPS](https://developers.cloudflare.com/ssl/edge-certificates/additional-options/always-use-https/)
- [Cloudflare HTTP Strict Transport Security](https://developers.cloudflare.com/ssl/edge-certificates/additional-options/http-strict-transport-security/)
