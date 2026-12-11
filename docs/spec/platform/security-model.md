# Security model

> **Build-fast phase:** the trust boundaries and threat model below reflect the live architecture on
> `main` and explicitly distinguish enforced controls from planned surfaces and tracked hardening
> gaps. The CVE and SAST scanner **merge gates** (CodeQL, Semgrep, OSV-Scanner, and Trivy) remain
> **parked** until the dependency tree is final, so they do not block build work on dependency
> noise. See the parked-gate table in [local-quality-gates.md](./local-quality-gates.md) and
> [ADR-0035](../../adr/0035-security-automation-and-supply-chain-integrity-are-an-enforced-ci-contract.md).
> Gitleaks secret scanning, `pnpm audit --audit-level=high`, the Action SHA-pin and pnpm install
> quarantine guards, `dependency-cruiser`, hosted security-header wiring tests, Wrangler secret and
> isolation invariants, and `@splitch/architecture` security-boundary checks gate every change
> today.

Security is an **enforced product contract** in splitch, on the same footing as statistical rigor
(ADR-0030) and privacy (ADR-0032). This document is the canonical statement of trust boundaries,
threat coverage, architectural enforcement, and tracked hardening gaps; detailed enforcing contracts
live in the linked specifications, in
[system-architecture.md](../../architecture/system-architecture.md), in the LikeC4 architecture model
under [packages/architecture](../../../packages/architecture/README.md), and in
[SECURITY.md](../../../SECURITY.md) at the repository root.

## Principle

Secure by default, least privilege, fail loud. A control that can be silently bypassed is not a
control. Every credential, every cross-App read, every Worker boundary, and every outbound call is
scoped, validated, and auditable.

## Architecture integration

Every trust boundary below maps directly onto capability Workers, named service-binding entrypoints,
Durable Objects, and stores checked against production Wrangler configs and TypeScript source in CI
([ADR-0066](../../adr/0066-the-architecture-model-is-likec4-checked-against-deploy-config.md)):

| Security view (`9 Security and threat model`) | Covers                                                                                                                  | Boundaries  |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ----------- |
| `security-threat-model`                       | System-wide trust zones, all eight Workers, public vs binding-only surfaces, stores, and drill-downs                    | 1 through 7 |
| `security-public-edge-and-integrations`       | Evaluation Worker, health-only Event Ingest, Admission Gates, Exposure Tickets, and Convex/Cloudflare/Sentry egress     | 1, 6        |
| `security-auth-and-delegation`                | Auth API doors, Control Panel CSRF/cookies/WebSockets, MCP OAuth/PATs, signed bindings, replay guards, and Policy gates | 3, 4, 5, 7  |
| `security-isolation-and-privacy`              | D1/KV/DO/Tinybird/R2 App isolation, `app_entity_identity_key`, 10 s traffic leases, 7-store reset, and privacy jobs     | 2, Privacy  |

Machine-checked architecture invariants enforcing these boundaries on every PR:

- `packages/architecture/src/security.test.ts` verifies that all four views above stay reachable
  from System context, cover every deployed Worker and `#trust-boundary` element, match production
  Wrangler public/binding-only isolation, and stay in sync with the view IDs referenced here and in
  [system-architecture.md](../../architecture/system-architecture.md).
- `packages/architecture/src/wrangler-invariants.test.ts` enforces zero committed secrets in `vars`,
  preview vs production cross-Worker binding isolation, `workers_dev: false` across hosted targets,
  `observability.redact_query_string: true`, `auth-api` `global_fetch_strictly_public`, least-privilege
  store isolation on `analysis-api`, `mcp-server`, and `marketing`, distinct hosted JWKS trust roots,
  and dedicated per-target privacy export buckets.
- `packages/observability/src/hosted-worker-security-wiring.test.ts` verifies that every Worker
  default `fetch` handler and exported `WorkerEntrypoint` wraps requests with `wrapWorkerHandler`
  (production HTTPS 308 redirect, baseline security headers, HSTS, and Sentry `strictTraceContinuation`).
- `.dependency-cruiser.cjs` (`pnpm depcruise`) blocks cross-app imports, raw `drizzle-orm/d1`
  imports outside `packages/db/src/repo/client.ts`, and platform-surface leaks into client SDKs.

## Trust boundaries

The runtime has seven boundaries where untrusted input, cross-App state, credentials, or external
networks meet trusted platform state, plus cross-cutting Privacy and Supply Chain contracts.

### 1. Public edge and data plane (`edge.splitch.dev`, health-only `ingest.splitch.dev`)

Untrusted browsers and customer runtimes reach `apps/evaluation-api` (`edge.splitch.dev`) with a
**Client Key** or **API Key**. `apps/event-ingest-api` (`ingest.splitch.dev`) serves health only
(`/` and `/health`); every other path returns `404`. All public `track()` and `activate()` requests
enter `evaluation-api` and cross to `event-ingest-api` over its `EvaluationEntrypoint` service
binding.

- **Client Key surface (public):** auto-provisioned with `origin_allowlist = null` (open to all
  origins) with loud open-state surfacing and one-action lock-down (ADR-0034). A non-empty allowlist
  enforces `Origin` (with `Referer` fallback) and fails loud with `403 ORIGIN_NOT_ALLOWED`. Live
  capabilities are `evaluate`, non-exposing `evaluate-all` (usage billing + Exposure Ticket minting),
  `exposures` (Exposure Ticket redemption + holdover write), `evaluation-telemetry`, redacted
  `verify` (ADR-0037), `track()` (`POST /api/sdk/events`), `activate()` (`POST /api/sdk/activations`),
  and OFREP single/bulk evaluation. `peekVariant()` and integration routes are **API-Key-only**.
  **Web Event `web.track()` (`POST /api/sdk/web-events`) is planned and not yet built.** Client Keys
  never read Flag Configuration, Event Definitions, or analytics.
- **Anti-forgery and strict intake:** Precomputed Evaluations mint HMAC-SHA256 **Exposure Tickets**
  (`EXPOSURE_TICKET_KEY`, with optional `EXPOSURE_TICKET_KEY_PREVIOUS` rotation overlap, 24 h TTL,
  constant-time MAC check, bound to `(app_id, environment_id, identity_version)`). The Entity writer
  reserves the first-touch winner for a verified Ticket (ADR-0048). The `EXPOSURE_REDEMPTION_CLAIMS`
  DO coordinates integration retries and retains legacy Ticket claims. Mutating data-plane JSON
  routes enforce `application/json`, a 32 KiB streaming body cap (`@splitch/bounded-body`), and an
  iterative JSON depth cap of 64. Metric Events validate strictly against published Event
  Definitions (immutable machine-token allowlists, no
  free-form strings, 38 banned direct-PII property names, uniform `409 ACTIVATION_NOT_AVAILABLE`
  under Client Keys).
- **Rate limiting and admission:** per-credential `EVALUATION_RATE_LIMITER` (3000 tokens / 10 s per
  POP, default 100 rps, corrupt overrides fail closed), optional `METRIC_EVENT_RATE_LIMIT` DO for
  explicit per-credential overrides, and per-`(app_id, environment_id, ingest_stream)` SQLite
  `INGEST_ADMISSION_GATE` DOs capping rows/s and bytes/s. Packed Evaluation usage arrives via the
  `raw_evaluations` Queue. The consumer checks App identity generation and charges capacity before
  writing those rows to Tinybird. For sharded Exposures, Event Ingest validates the frozen Run and
  charges admission before Evaluation enqueues the row. The consumer checks App identity generation
  and Entity deletion cutoffs before appending the batch.
  No monthly Organization Evaluation quota is enforced inline yet, and Cloudflare WAF rules currently
  cover only `/agent/identity` (ADR-0034).
- **Transport security:** `wrapWorkerHandler` redirects `http:` to `https:` (`308`) before auth or
  body reads on production Worker requests and sets `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: strict-origin-when-cross-origin`, and per-host one-year HSTS
  (`Strict-Transport-Security: max-age=31536000`; `includeSubDomains` and `preload` stay disabled
  until full-zone HTTPS inventory review). Static assets served directly by Cloudflare Assets on
  `app.splitch.dev` and `splitch.dev` currently bypass Worker `fetch()`; see tracked gaps below.
- **Canonical contracts:** **ADR-0034**, **ADR-0037**, **ADR-0040**, **ADR-0042**, **ADR-0043**,
  **ADR-0048**, [`edge-ingest-contract`](../pipeline/edge-ingest-contract.md),
  [`evaluate-all-endpoint`](../sdk/evaluate-all-endpoint.md),
  [`exposures-endpoint`](../sdk/exposures-endpoint.md).

### 2. App and Organization isolation (D1, KV, Durable Objects, Tinybird, R2)

D1 and Tinybird have **no database-enforced row-level security**. Application-enforced scoping at
each data-access seam is the primary cross-App isolation boundary.

- **D1 (`splitch-production-d1`):** every App-scoped read and write routes through
  `createRepository` in `@splitch/db`, which requires a minted `TenantScope`/`EnvScope` token
  (module-private `WeakSet`) and injects non-skippable `WHERE app_id = ?` predicates via
  `scopedTable`. Enforced on every PR by `dependency-cruiser` (`no-raw-d1-client-outside-db-seam`)
  and scanned daily by Semgrep (`splitch-no-raw-d1-client-outside-seam`,
  `splitch-tenant-scoping-required`). One known exception (`app-identity-reset-runtime.ts`) currently
  calls `env.DB.prepare` directly with bound `app_id` parameters and is tracked for migration into
  `@splitch/db`.
- **Workers KV:** keys are namespaced by `app_id` and `environment_id` (`app:{appId}:{envId}:*`,
  `assignment:{appId}:{idType}:{targetingKeyHash}`). Credential caches (`ak:{sha256}`, `ck:{sha256}`)
  carry authoritative D1 `organizationId`, `appId`, `environmentId`, and Temporary Environment
  `expiresAt`, serialized through `CredentialCacheWriterDurableObject`; permanent
  `revoked:{cacheKey}` markers take precedence over mutable entries.
- **Durable Objects:** named strictly by App (`app-identity:{appId}`, `${appId}:app-identity-inventory`,
  `HOLDOVER_WRITE_APP_INVENTORY`), `(App, Environment)` (`CONFIG_STORE_WRITER`,
  `INTEGRATION_DELIVERY`, `EXPOSURE_REDEMPTION_CLAIMS`), `(App, Environment, stream)`
  (`INGEST_ADMISSION_GATE`), or `(App, Entity)` (`ASSIGNMENT_STORE_WRITER`, `HOLDOVER_WRITE_OUTBOX`,
  `ENTITY_METRIC_PRIVACY`).
- **Tinybird:** never queried directly by clients or agents. Authorization is enforced by mandatory
  non-defaulted `{{String(app_id)}}` (or `{{String(organization_id)}}`) parameters injected by
  `analysis-api` paired with explicit SQL `WHERE` predicates in every App-scoped pipe (plus
  post-query row scope verification where individual rows return). `app_id`-first
  `ENGINE_SORTING_KEY` is the co-required physical range-scan performance contract, not an
  authorization boundary. Residual token-scoping gaps (broad `TINYBIRD_DELETE_TOKEN`, shared
  `TINYBIRD_READ_TOKEN` access to cross-App `metric_event_claim_retention_backfill.pipe`, and
  unscoped datafile grants) are tracked below.
- **R2 (`PRIVACY_EXPORTS`):** dedicated bucket per Wrangler target (`local`, `shared-preview`,
  `production`), 24 h object retention, and 1-day incomplete-multipart abort lifecycle rule.
- **Canonical contracts:** **ADR-0018**, **ADR-0027**, **ADR-0064**,
  [`multi-tenant-isolation`](./multi-tenant-isolation.md),
  [`d1-and-tinybird-data-access`](../control-plane/d1-and-tinybird-data-access.md).

### 3. Credentials, tokens, and cryptographic keys

Credentials and platform secrets are separated by blast radius and lifecycle:

- **API Key (secret, server-side SDK):** SHA-256 hashed in D1, returned once at creation, never read
  back or logged. Scoped to one `(App, Environment)` and `data-plane:evaluate` / `data-plane:write`.
  Revocation writes a permanent `revoked:*` KV marker plus tombstone and fails loud on propagation
  failure (ADR-0034). Expired Temporary Environment credentials fail closed with `410
ENVIRONMENT_EXPIRED` before billing or rate limiting.
- **Client Key (public, client-side SDK):** safe to embed; open-by-default with loud surfacing and
  one-action origin lock-down; restricted to the data-plane capabilities in Boundary 1.
- **Personal Access Token (PAT, `spl_pat_<64hex>`):** user-bound management secret for CLI
  (`SPLITCH_TOKEN`, never CLI flags) and remote MCP. Fast-checked in `SESSION_STORE` KV (which
  governs local MCP protocol methods such as `initialize` and `tools/list`) and authoritatively
  verified in D1 with live membership and role-ceiling intersection on every Control Plane call
  (including every delegated MCP tool call and every direct CLI/API call). Finite issuance within a login access token's covered targets, role ceilings, and write
  authority needs no extra approval (note: a tracked code defect currently requires step-up on
  `membership-wide-read` sessions). Broad `all` grants, wider authority, widening updates, permanent
  issuance, or rotation of broad/permanent tokens require browser-approved `pat-management` step-up.
- **PAT step-up authorization & single-use recovery:** Auth API issues `pat-management` JWTs only
  via fresh device-code approval (`scopes: []`, unique `jti`, `auth_door: "device_flow"`, max 300 s
  TTL, no refresh session; refused by refresh, identity-assertion exchange, and `client_credentials`).
  CLI keeps it in memory only, sends it once in `Splitch-PAT-Authorization`, and scrubs it on error.
  Control Plane independently verifies signature, issuer, audience, kind, freshness, and subject;
  other bearer routes refuse it. D1 consumes `jti` atomically with create/update; rotation claims
  approval and current-hash state before KV writes and uses minute-cron recovery (`runPersonalAccessTokenRetention`)
  after 300 s to revoke and tombstone both hashes on failure. Terminal consumption records stay for
  approval expiry + 24 h; unresolved claims never expire by age alone. Strict narrowing/expiry
  shortening needs no approval via login session; PAT bearers cannot create, update, or rotate PATs;
  list/revoke/revoke-all work from every owner door; logout does not revoke PATs; preview-only smoke
  grant cannot obtain step-up or mint `all`/permanent PATs.
- **Session, signing, and encryption secrets:**
  - `ACCESS_TOKEN_SECRET` (private RS256 signing key held exclusively by `auth-api`;
    `control-plane-api` verifies tokens against `auth-api`'s public JWKS cached up to 300 s at the
    edge plus 600 s in-process per ADR-0054) and `ASSERTION_SIGNING_SECRET` (15 m HMAC identity
    assertions).
  - Control Panel `__session` opaque tokens (`spl_<64hex>`, SHA-256 hashed in `SESSION_STORE`, 30 d
    cap; WorkOS refresh/access tokens remain server-side only).
  - Inter-Worker delegation secrets: `CONTROL_PANEL_DELEGATION_SECRET`,
    `MCP_CONTROL_PLANE_DELEGATION_SECRET`, and `SPLITCH_EVENT_INGEST_TOKEN`.
  - At-rest KEKs and signing keys: `EVALUATION_PRIVACY_SALT` (derives per-App AES-256-GCM KEKs for
    `app_entity_identity_key`), `CONVEX_WEBHOOK_KEK`, `INTEGRATION_SECRET_KEK`,
    `EXPOSURE_TICKET_KEY` (with optional `EXPOSURE_TICKET_KEY_PREVIOUS` rotation overlap), and
    `PRIVACY_EXPORT_URL_SECRET`.
  - Scoped Tinybird tokens distributed per Worker (`TINYBIRD_INGEST_TOKEN`, `TINYBIRD_READ_TOKEN`,
    `TINYBIRD_COPY_TOKEN`, `TINYBIRD_DELETE_TOKEN`, `TINYBIRD_SNAPSHOT_COPY_TOKEN`,
    `TINYBIRD_RUN_SNAPSHOT_TOKEN`, `TINYBIRD_APPROVAL_ARCHIVE_WRITE_TOKEN`,
    `TINYBIRD_APPROVAL_ARCHIVE_READ_TOKEN`).
- **Automated enforcement:** Gitleaks (`secrets:staged`, `secrets:range`),
  `scripts/hosted-worker-secret-contract.test.mjs`, `scripts/turbo-worker-secret-env.test.mjs`, and
  `wrangler-invariants.test.ts` gate every PR. Repo-local Semgrep rules (`splitch-api-key-never-returned`,
  `splitch-no-secret-in-logs`) run daily in advisory SARIF mode until lockdown.
- **Canonical contracts:** [`credentials-and-keys`](../control-plane/credentials-and-keys.md),
  [`personal-access-tokens`](../control-plane/personal-access-tokens.md),
  [`personal-access-token-permissions`](../control-plane/personal-access-token-permissions.md),
  [`auth-doors`](../control-plane/auth-doors.md).

### 4. Principals, auth doors, and authorization

Every human and coding agent resolves to one WorkOS user principal; authorization is single-sourced
on live D1 membership and narrowed by token grants and Environment Policy.

- **Active doors:**
  - **Control Panel (`app.splitch.dev`):** WorkOS AuthKit interactive OAuth -> server-side KV
    session -> `SignedControlPanelEntrypoint`.
  - **Remote MCP (`mcp.splitch.dev`):** RFC 9728 Protected Resource Metadata -> WorkOS AuthKit OAuth
    JWT (exact `iss`, exact MCP `aud`, `revoked:{sub}`, fails closed with `503` + `Retry-After: 5` on
    JWKS transport faults) OR PAT -> `McpEntrypoint`. `McpSessionDurableObject` binds session state
    strictly to `subject`.
  - **CLI & public Control Plane API (`api.splitch.dev`):** Door C device flow (`splitch-cli`
    allowlist, `AuthAbuseRateLimit` DO at 10/hr IP and 10,000/hr global, two-pass ID-before-key
    selector resolution blocking key-spoofing capture, optional `membership-wide-read` GET-only
    grant); Door B anonymous provisional registration (Turnstile + `AuthAbuseRateLimit` DO -> 24 h
    provisional Org/App -> claim ceremony with WorkOS OTP or `interaction_required` consent at
    `CONTROL_PANEL_ORIGIN`, atomic guarded D1 transfer); or `SPLITCH_TOKEN` PAT.
  - **Shared-preview smoke grant:** `client_credentials` on `auth-api`, enabled only when
    `SPLITCH_PLATFORM_TARGET === "shared-preview"` and `SPLITCH_SMOKE_CLIENT_SECRET` is configured;
    disabled in production.
- **Paused door:** Door A (**ID-JAG** trusted-IdP assertion auth) fails closed at `POST
/agent/identity`, and `POST /agent/event/notify` verifies SET signatures and `JTI_CACHE` receipts
  as a no-op stub while Door A remains paused.
- **Authorization & governance:** fixed 10-step request pipeline in `@splitch/worker-runtime`
  (media-type, bounded body, JSON depth, Zod validation, auth, rate limit, PAT narrowing, selector
  resolution, Org/App/Env co-scope, idempotency). **Environment Policies and Approval Requests**
  (ADR-0029) require second-person Review on gated Flag/Segment/Promotion/Run mutations (blocking
  self-review under `approve` policy and excluding `temporary_environments`-only PATs; see tracked
  policy-downgrade gap below). **Temporary Environments** (ADR-0060) enforce <= 7 d lifetime,
  all-`allow` policy, zero Experiments, and dedicated `temporary_environments` PAT permission.
- **Canonical contracts:** **ADR-0022**, **ADR-0029**, **ADR-0054**, **ADR-0060**,
  [`access-control-matrix`](../control-plane/access-control-matrix.md),
  [`auth-doors`](../control-plane/auth-doors.md),
  [`worker-runtime`](./worker-runtime.md),
  [`temporary-environments`](../control-plane/temporary-environments.md).

### 5. Inter-Worker boundaries and service bindings

Capability Workers are isolated trust boundaries (ADR-0017, ADR-0046, ADR-0065). All hosted targets
set `workers_dev: false` and isolate preview vs production service and cross-script DO bindings
(enforced by `wrangler-invariants.test.ts`).

- **Signed, replay-guarded bindings:**
  - `control-panel` -> `control-plane-api.SignedControlPanelEntrypoint`: refuses caller
    `Authorization`, restricts to an allowlisted `ControlPanelOperation` set, verifies HMAC-SHA256
    `x-splitch-panel-delegation` (30 s TTL, canonical query+body SHA-256, nonce), and claims each
    nonce once in 16-shard `PANEL_DELEGATION_REPLAY` DO.
  - `mcp-server` -> `control-plane-api.McpEntrypoint`: terminates caller bearer at MCP (ADR-0065),
    signs HMAC-SHA256 `x-splitch-mcp-delegation` (30 s TTL, `operationId`, method, path+query,
    `bodySha256`, `jti`), and claims `jti` once in 16-shard `MCP_DELEGATION_REPLAY` DO. `mcp-server`
    has zero D1, Tinybird, R2, or data-plane bindings.
- **Binding-only internal planes:**
  - `analysis-api` has **no public routes** in any environment; its default fetch serves health only,
    and `ControlPlaneEntrypoint` serves all analytics/privacy routes behind `control-plane-api`.
  - `event-ingest-api` mounts `/api/internal/*` (`SPLITCH_EVENT_INGEST_TOKEN` constant-time check)
    and delegated `sdk_track`/`sdk_activate` only on `EvaluationEntrypoint`, and privacy/reset routes
    only on `ControlPlaneEntrypoint`.
  - `evaluation-api` <-> `control-plane-api` (`EvaluationEntrypoint` / `ControlPlaneEntrypoint`) and
    `control-plane-api` -> `analysis-api` / `event-ingest-api` pass unsigned
    `x-splitch-delegated-identity` JSON headers trusting Cloudflare service-binding isolation plus
    downstream path-vs-identity checks (`delegatedIdentityFor`; authenticity/freshness hardening
    tracked in `SPL-539`). `evaluation-api` and `analysis-api` still retain exported
    `MCP_DELEGATION_REPLAY` DO classes pending a future `deleted_classes` migration.
- **Canonical contracts:** **ADR-0017**, **ADR-0046**, **ADR-0065**,
  [system-architecture.md](../../architecture/system-architecture.md).

### 6. First-party integrations and outbound egress

Outbound HTTP requests from platform Workers to customer-supplied or third-party endpoints are an
SSRF and data-leakage boundary.

- **Convex (`@splitch/convex`, ADR-0049):** API-Key-only installation and snapshot pull. Callback
  secrets are encrypted in D1 under `CONVEX_WEBHOOK_KEK` (AES-256-GCM) and never returned. Callbacks
  must be HTTPS port 443, public DNS hostname (rejecting IP literals, single-label hosts, 12
  private/reserved suffixes, and `splitch.dev` / `*.splitch.dev` / `splitch-control-plane-api*.workers.dev`),
  ending in `/configuration`, re-checked at registration, verification, and dispatch. Requests with
  `callbackVerification: "hmac-sha256"` must pass an active `callback.verify` HMAC challenge and
  return constant-time-verified `Splitch-Callback-Proof` before D1 insert. Outbound nudges use
  `Splitch-Signature` HMAC-SHA256, `redirect: "manual"`, 5 s timeout, and Environment-scoped
  `IntegrationDeliveryDurableObject`; 404 deployment probes map only validated `*.convex.site` hosts
  to `https://<name>.convex.cloud/version`.
- **Cloudflare Workers (`@splitch/cloudflare`, ADR-0050):** API-Key-only registration, push secrets
  encrypted under `INTEGRATION_SECRET_KEK`, pushes signed with `Splitch-Signature` HMAC-SHA256 over
  `${timestamp}.${deliveryId}.${body}`. The Environment coordinator sends pushes with
  `redirect: "manual"` and a 5 s timeout. Registration validates
  `https://*.workers.dev/integrations/splitch/configuration`; missing receiver challenge, dispatch
  re-validation, and `deleteEntity` parity are tracked in the gaps table below.
- **Sentry change tracking:** Organization-admin installation (`INTEGRATION_SECRET_KEK`), signed with
  `X-Sentry-Signature` HMAC-SHA256, opaque WorkOS user IDs (no PII), strict `sentry.io` /
  `*.sentry.io` (or `SENTRY_WEBHOOK_ALLOWED_HOSTS`) URL and path validation re-checked at dispatch.
- **Inbound Exposure batch verification:** `POST /api/integrations/{convex,cloudflare}/exposures`
  requires an API Key (`data-plane:evaluate`, max 25 items, 32 KiB body), verifies active
  installation status in D1 via `CONTROL_PLANE_API`, checks timestamp bounds (`<= 24 h` old,
  `<= 5 m` future, inside Run window), recomputes deterministic `evaluatePath` against the frozen Run
  config, and claims each item once in `EXPOSURE_REDEMPTION_CLAIMS`.
- **Outbound JWKS/SET egress (`auth-api`):** enforces Cloudflare's `global_fetch_strictly_public`
  compatibility flag on every target (`wrangler-invariants.test.ts`), `redirect: "manual"`, and
  strict HTTPS/public-host validation on `trusted_idps.jwks_uri`. (`control-plane-api` does not yet
  set `global_fetch_strictly_public`; tracked below.)
- **Canonical contracts:** **ADR-0049**, **ADR-0050**, **ADR-0061**,
  [`convex-integration-api`](../sdk/convex-integration-api.md),
  [`cloudflare-integration-api`](../sdk/cloudflare-integration-api.md),
  [`sentry-integration`](../sdk/sentry-integration.md).

### 7. Browser UI and live-update WebSockets (`app.splitch.dev`, `splitch.dev`)

- **Cookies and CSRF (`apps/control-panel`):** `__session`, `__session_state`, and last-visited
  scope cookies are serialized exclusively through `serializeHttpOnlyCookie` (`HttpOnly; Secure;
SameSite=Lax; Path=/`, host-only; monitored daily by Semgrep `splitch-control-panel-no-raw-set-cookie`).
  Because `SameSite=Lax` still sends cookies from sibling `*.splitch.dev` subdomains, all
  `createServerFn` mutations pass through `panelServerFnCsrfMiddleware` (`src/start.ts`), and direct
  POST routes (`/auth/logout`, `/claim/consent/$attemptId`) call `rejectCrossOriginWrite`
  (`origin === url.origin`; monitored daily by `splitch-control-panel-route-write-handler-csrf`).
  Open-redirect validation blocks cross-origin and auth return paths.
- **Clickjacking & indexing:** Control Panel SSR responses set `Content-Security-Policy:
frame-ancestors 'none'`, `X-Frame-Options: DENY`, and `X-Robots-Tag: noindex, nofollow`. (Full
  XSS-restricting CSP directives and `__Host-` cookie prefixes remain tracked gaps.)
- **Live-update WebSockets:** upgrade requires `GET`, `https:` (non-local), exact `Origin ===
url.origin`, empty query string, no `sec-websocket-protocol`, and valid session before forwarding
  to `ConfigStoreDurableObject`, which rechecks `SESSION_STORE` every 60 s and on incoming messages
  for `panel-session` connections (gaps for stale membership snapshots and bearer sockets are tracked
  below).
- **Marketing (`splitch.dev`):** stateless TanStack Start + `ASSETS` Worker with zero DB, KV, DO,
  secret, or service bindings.
- **Canonical contracts:** [`session-loader-isolation`](../frontend/session-loader-isolation.md),
  [`websocket-lifecycle`](../frontend/websocket-lifecycle.md),
  [`live-updates-do`](./live-updates-do.md).

## Privacy and data lifecycle

PII handling, pseudonymization, export, deletion, and redaction are enforced product contracts
(**ADR-0032**, **ADR-0044**, **ADR-0056**, **ADR-0057**):

- **Pseudonymization & key compromise recovery:** raw Targeting Keys are used in memory and
  discarded. Durable stores hold `${keyVersion}:${HMAC_SHA256(app_entity_identity_key, idType + ":" + targetingKey)}`,
  where each App's random 32-byte key is AES-256-GCM wrapped under `EVALUATION_PRIVACY_SALT` in
  `ConfigStoreDurableObject` (`app-identity:{appId}`) and cached on data-plane isolates via 10 s
  authority-issued leases. Compromised-key reset fences new leases, waits for lease expiry, records
  purge proofs across all seven stores (Runs/credentials, delivery/KV, assignments, Tinybird
  analytics, retry claims, `entity_deletions`, and `privacy_requests.subject_ref`/R2 exports),
  destroys old epochs, and activates `app-v(N+1)`.
- **Export & deletion:** Entity export and delete routes (`POST /apps/:appId/privacy/entities/{export,delete}`)
  enqueue request-ID-only messages to `PRIVACY_JOBS_QUEUE`, enforce immediate `entity_deletions`
  tombstones and ADR-0056 writer-preferred delivery-reset locks in `ENTITY_METRIC_PRIVACY`, retain
  payload-free Metric Event retry-suppression claims, and stream exports to private R2
  (`PRIVACY_EXPORTS`, 24 h TTL) downloaded via 15-minute HMAC-signed URLs (`PRIVACY_EXPORT_URL_SECRET`,
  `Cache-Control: private, no-store`). User, Organization, and App export/delete endpoints currently
  return `503 SERVICE_UNAVAILABLE` until implemented.
- **Telemetry redaction:** every Worker sets `observability.redact_query_string: true`, Sentry
  `strictTraceContinuation: true`, and `@splitch/privacy` recursive scrubbers across Workers, CLI,
  MCP, and Control Panel.
- **Canonical contracts:** **ADR-0032**, [`privacy-data-lifecycle`](./privacy-data-lifecycle.md),
  [`observability-pii-scrubbing`](../frontend/observability-pii-scrubbing.md).

## Supply chain and CI/CD

The build and release pipeline is a trust boundary (ADR-0035):

- **Install quarantine:** `pnpm-workspace.yaml` enforces `minimumReleaseAge: 4320` (3 days),
  `minimumReleaseAgeStrict: true`, `minimumReleaseAgeIgnoreMissingTime: false`,
  `blockExoticSubdeps: true`, and explicit `allowBuilds`. `scripts/privileged-toolchain-pin.test.mjs`
  fails CI if any quarantine setting is loosened or an exclusion is added.
- **Action & container pinning:** every third-party GitHub Action across `.github/workflows/` and
  `.github/actions/` is pinned to a full 40-char commit SHA with a version comment (checked by
  `privileged-toolchain-pin.test.mjs` and GitHub Actions policy). StepSecurity Harden-Runner runs in
  `egress-policy: audit` mode on every job that checks out code, including all three jobs of
  `deploy-production.yml`. Every checkout sets `persist-credentials: false` except the four
  `*-release.yml` `draft-release` jobs (which use a scoped GitHub App token to tag draft releases).
  Semgrep and OSV-Scanner run in `@sha256:` digest-pinned containers; `gitleaks` is SHA-256 verified
  on download in `ci.yml`.
- **Per-PR gates (`ci.yml` Verify):** Gitleaks (`secrets:range`), `pnpm audit --audit-level=high`,
  `dependency-cruiser`, `knip`, `format:check`, `spec:lint`, `docs:lint`, CLI/MCP parity, request
  contract compatibility, script tests (SHA-pins, quarantine, hosted secret contracts, publish gate
  order), lint (`@splitch/repo-lint`), typecheck, tests (including `wrangler-invariants.test.ts`,
  `security.test.ts`, and `hosted-worker-security-wiring.test.ts`), build, and conditional D1/Tinybird
  local validation. Turborepo remote cache enforces signed artifacts (`remoteCache.signature: true`).
- **Daily non-gating & dispatch-only scans:** `security.yml` runs OSV-Scanner, Semgrep (`p/default`
  plus 6 `.semgrep/splitch.yml` rules), Trivy (`HIGH,CRITICAL`), and OpenSSF Scorecard daily at 08:23
  UTC, uploading SARIF and opening one deduped issue only on scanner operational failure. CodeQL
  (security-extended) is dispatch-only until the lockdown milestone.
- **Package releases (`*-publish.yml`):** `@splitch/{sdk,cli,convex,cloudflare}` publish via npm OIDC
  trusted publishing (`--provenance`, no stored npm token) behind fail-closed checks verifying public
  repo visibility, immutable published GitHub release, and 4-way SHA identity.
- **Disclosure & full CI control list:** [`SECURITY.md`](../../../SECURITY.md),
  [`deployment-pipeline`](./deployment-pipeline.md), [`sdk-release`](./sdk-release.md).

## Threat model (summary)

| Threat                                               | Boundary | Primary control                                                                                                                      | Enforcing check / status                                                                      |
| ---------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| Edge abuse (flooding, scraping, bot signups)         | 1, 4     | Origin allowlists; `EVALUATION_RATE_LIMITER`; `INGEST_ADMISSION_GATE`; Turnstile + `AuthAbuseRateLimit`                              | Runtime DO/RL bindings; WAF beyond `/agent/identity` & inline billing quotas remain deferred  |
| Exposure forgery or replay                           | 1, 6     | HMAC Exposure Tickets with key rotation, Entity writer first-touch reservation, and deterministic Run recomputation for integrations | Runtime verification; see `If-None-Match: *` billing gap below                                |
| Cross-App data access (D1, KV, DO, Tinybird, R2)     | 2        | Minted `createRepository` scopes; KV/DO key prefixes; Tinybird `app_id` param + SQL `WHERE` + post-check                             | `depcruise`, `security.test.ts`, `wrangler-invariants.test.ts`; Semgrep daily advisory        |
| Leaked or over-scoped credentials / PAT escalation   | 3, 4     | API Keys hashed & never returned; fail-loud KV `revoked:*`; PAT live-membership ∩ grants + 300 s step-up                             | Gitleaks, `hosted-worker-secret-contract`, runtime D1 claims + cron recovery                  |
| Privilege escalation or policy bypass across doors   | 4        | Access-control matrix; live D1 membership check; Environment Policies & second-person Approvals                                      | `@splitch/worker-runtime` 10-step guard; see Policy-downgrade gap below                       |
| Inter-Worker delegation forgery or replay            | 5        | `workers_dev: false`; binding-only entrypoints; HMAC Panel/MCP delegations + 16-shard replay DOs                                     | `wrangler-invariants.test.ts`, `@splitch/architecture` conformance & `security.test.ts`       |
| Outbound SSRF via integration webhooks / IdP JWKS    | 6        | HTTPS/public-host/own-domain validation; Convex `callback.verify`; `redirect: "manual"`; `auth-api` flag                             | Runtime validators + `wrangler-invariants.test.ts`; see `control-plane-api` & Cloudflare gaps |
| Same-site `*.splitch.dev` CSRF / clickjacking / WS   | 7        | `panelServerFnCsrfMiddleware` + `rejectCrossOriginWrite`; `HttpOnly`/`SameSite=Lax`; `frame-ancestors`                               | Control Panel tests + daily Semgrep rules; see `__Host-`, CSP, and WS staleness gaps          |
| Secret or PII leak in source, logs, or telemetry     | 3, Priv  | Gitleaks; `redact_query_string`; `strictTraceContinuation`; `@splitch/privacy` scrubbers; Event allowlists                           | Gitleaks PR/hook gate; `hosted-worker-security-wiring.test.ts`; Semgrep daily advisory        |
| Compromised App identity key or deleted-data revival | Priv     | `app_entity_identity_key` + 10 s leases + 7-store reset proof chain; immediate tombstones & RW lock                                  | Privacy lifecycle tests; User/Org/App endpoints & operator reset HTTP door pending            |
| Plaintext credential transport                       | 1, 7     | Production `308` HTTPS redirect + per-host 1-year HSTS in `wrapWorkerHandler`                                                        | `hosted-worker-security-wiring.test.ts`; see static-asset `_headers` gap below                |
| Malicious dependency, CVE, or repointed Action tag   | Supply   | pnpm 3-day quarantine + `blockExoticSubdeps`; `pnpm audit`; SHA-pinned Actions; Harden-Runner; OIDC                                  | `ci.yml` Verify + `privileged-toolchain-pin.test.mjs`; OSV/Trivy/Semgrep/CodeQL parked        |

## Tracked hardening gaps and residual risks

Verified during the code-level security review and tracked here so the threat model never overstates
enforcement:

| Priority | Gap / residual risk                                                                                                                                                                                                                                                                                                                                                    | Boundary        | Current mitigation / next step                                                                                                                                         | Tracking                                             |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| High     | **Environment Policy downgrade without approval or audit:** `PATCH /apps/:appId/envs/:environmentId` requires only App `admin` + PAT `write` and writes no audit event, allowing `approve -> allow` self-bypass.                                                                                                                                                       | 4               | Require owner authority or approval gate on Policy relaxation and emit `control_plane_audit_events` on every Policy change.                                            | `SPL-883`                                            |
| High     | **Stale / indefinite live-update WebSockets:** `control-plane` bearer sockets never revalidate after upgrade, and `panel-session` sockets check only cached KV `session.orgs` (never live D1 membership or `revoked:{sub}`).                                                                                                                                           | 4, 7            | Revalidate bearer sockets on alarm/revocation, refresh or verify live D1 membership on Panel revalidation, and evict on WorkOS revocation.                             | `SPL-874`                                            |
| High     | **Broad Tinybird tokens & cross-App backfill pipe:** `TINYBIRD_DELETE_TOKEN` (`/v0/sql` + multi-datasource delete), shared `TINYBIRD_READ_TOKEN` (reads `metric_event_claim_retention_backfill.pipe`), and `TINYBIRD_COPY_TOKEN` lack datafile-scoped `TOKEN` grants.                                                                                                  | 2, 3            | Define least-privilege datafile tokens per Worker and isolate system-sweep pipes from customer-read tokens.                                                            | `SPL-884`, `SPL-767`, `SPL-850`                      |
| High     | **Outbound SSRF defense asymmetry:** `control-plane-api` omits `global_fetch_strictly_public`; Cloudflare integration lacks receiver challenge, `splitch-*.workers.dev` denial, and dispatch-time URL recheck.                                                                                                                                                         | 6               | Enable `global_fetch_strictly_public` on `control-plane-api` and align Cloudflare push validation with Convex callback verification.                                   | `SPL-885`                                            |
| Medium   | **Static-asset security header bypass:** Cloudflare Assets on `app.splitch.dev` (`apps/control-panel/public/_headers` lacks security headers) and `splitch.dev` (`apps/marketing` has no `public/_headers`, `run_worker_first: ["/"]`) bypass `wrapWorkerHandler`.                                                                                                     | 1, 7            | Add baseline security headers and HSTS to `control-panel` and `marketing` `_headers` (or `run_worker_first`) and cover with tests.                                     | `SPL-886`                                            |
| Medium   | **`resetCompromisedAppIdentity` RPC placement & raw D1 queries:** exposed on `ControlPlaneApi.EvaluationEntrypoint` (bound to internet-facing `evaluation-api`) with no audited operator HTTP route; `app-identity-reset-runtime.ts` uses raw `env.DB.prepare`.                                                                                                        | 2, 5, Priv      | Move reset orchestration behind an audited operator control-plane surface and migrate raw `env.DB.prepare` statements into `@splitch/db`.                              | `SPL-887`                                            |
| Medium   | **Control Panel browser hardening:** cookies omit `__Host-` prefix (allowing same-site `*.splitch.dev` cookie shadowing), CSP omits script/default-src directives, and AuthKit login omits PKCE.                                                                                                                                                                       | 7               | Adopt `__Host-` cookies, add strict CSP directives, and enable PKCE on AuthKit sign-in.                                                                                | `SPL-888`                                            |
| Medium   | **Bearer-URL privacy downloads & single-key rotation:** `GET /privacy/requests/:requestId/download` uses unauthenticated, un-rate-limited 15 m HMAC URLs; `ACCESS_TOKEN_SECRET` (also reused for device-grant HMAC), delegation secrets, and integration KEKs lack multi-key rotation (`EXPOSURE_TICKET_KEY` already supports `EXPOSURE_TICKET_KEY_PREVIOUS` overlap). | 3, 5, Priv      | Add rate limiting and optional dual-key `kid` rotation; separate device-grant HMAC key from RSA `ACCESS_TOKEN_SECRET`.                                                 | `SPL-890`, `SPL-891`                                 |
| Medium   | **Hosted preview & edge asymmetries:** `CONTROL_PLANE_ACTOR_RATE_LIMITER` is absent in `shared-preview`; `mcp-server` has no pre-KV rate limiter; `If-None-Match: *` on `evaluate-all` computes without billing; `membership-wide-read` fails closed when minting `permissions: []` PATs; shared single-concurrency Tinybird queues allow cross-App lag.               | 1, 3, 4         | Bind preview actor rate limiter, add MCP ingress rate limiting, fix `membership-wide-read` scope projection, and shard queues per ADR-0070.                            | `SPL-889`, `SPL-890`, `SPL-562`, `SPL-800`           |
| Medium   | **Planned / stubbed surfaces, CI hygiene, & parked merge gates:** Web Events (`POST /api/sdk/web-events`), User/Org/App privacy export/delete (`503`), `@splitch/cloudflare` `deleteEntity` parity, workflow toolchain/secret-check hygiene, and PR-gating Semgrep/OSV/Trivy/CodeQL remain unbuilt or parked until lockdown.                                           | 1, Priv, Supply | Wire Web Events and Cloudflare local deletion into reset/privacy proofs before launch; tighten workflow checks and enable parked scanner gates at lockdown (ADR-0035). | `SPL-74`, `SPL-300`, `SPL-773`, `SPL-885`, `SPL-892` |

## Sources

- [ADR-0017](../../adr/0017-all-cloudflare-stack-workers-serving-and-control-tinybird-analytics.md) (capability Workers and Cloudflare/Tinybird split)
- [ADR-0018](../../adr/0018-identity-and-operational-state-in-d1-hot-validation-in-kv-audit-in-tinybird.md) (D1 operational state; app-enforced App isolation)
- [ADR-0022](../../adr/0022-agent-and-human-auth-via-auth-md-one-principal-three-doors.md) (one principal across auth doors)
- [ADR-0029](../../adr/0029-environment-policy-configurable-per-change-type-confirmation-gates.md) (Environment Policy confirmation gates)
- [ADR-0032](../../adr/0032-privacy-data-lifecycle-is-an-enforced-product-contract.md) (privacy data lifecycle contract)
- [ADR-0034](../../adr/0034-edge-abuse-controls-are-a-cloudflare-enforced-product-contract.md) (edge abuse controls and fail-loud revoke)
- [ADR-0035](../../adr/0035-security-automation-and-supply-chain-integrity-are-an-enforced-ci-contract.md) (security automation and supply-chain CI contract)
- [ADR-0037](../../adr/0037-client-side-configuration-verification-tiered-by-credential.md) (tiered `/verify` disclosure)
- [ADR-0046](../../adr/0046-a-routes-public-address-follows-its-credential-not-its-owner.md) (public routing by credential and service-binding delegation)
- [ADR-0048](../../adr/0048-precomputed-evaluations-decouple-resolution-from-exposure-via-exposure-tickets.md) (Exposure Tickets)
- [ADR-0049](../../adr/0049-convex-local-evaluation-uses-nudge-pull-sync-and-transactional-exposure-delivery.md) (Convex signed nudge/pull sync and Exposure delivery)
- [ADR-0050](../../adr/0050-cloudflare-workers-use-a-customer-owned-durable-integration-worker.md) (Cloudflare durable integration Worker)
- [ADR-0054](../../adr/0054-control-plane-jwks-fetches-use-the-workers-subrequest-cache.md) (JWKS subrequest caching)
- [ADR-0056](../../adr/0056-privacy-durable-objects-exclude-reset-from-delivery-not-delivery-from-itself.md) (privacy DO reset-vs-delivery locking)
- [ADR-0057](../../adr/0057-evaluation-hot-path-uses-identity-leases-and-a-usage-outbox.md) (App identity traffic leases)
- [ADR-0065](../../adr/0065-mcp-reaches-every-owner-worker-through-the-control-plane.md) (MCP reaches every owner Worker through Control Plane)
- [ADR-0066](../../adr/0066-the-architecture-model-is-likec4-checked-against-deploy-config.md) (LikeC4 architecture model checked against deploy config)
- [system-architecture.md](../../architecture/system-architecture.md) (Worker trust boundaries, runtime bindings, and dependency-cruiser rules)
- [security-threat-model.c4](../../../packages/architecture/model/views/security-threat-model.c4) (LikeC4 `9 Security and threat model` views)
- [SECURITY.md](../../../SECURITY.md) (vulnerability disclosure policy and CI security controls)
