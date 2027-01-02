# Auth doors: three identity doors, one principal, claim ceremony

How a principal authenticates: the three identity doors (ID-JAG, anonymous/pre-claim, device flow),
the shared-preview `client_credentials` smoke grant, the claim ceremony, the `interaction_required`
error shape, and the provisional demo lifecycle.

For the scopes enumeration, resource access-token shape, trusted-IdP table, and the Worker
responsibility split, see [access-control-matrix.md](access-control-matrix.md).

## One principal, three identity doors

An agent is never a distinct principal. Every door produces a WorkOS user identity; authorization is
single-sourced on D1 membership, narrowed by PAT grants when present. The door is recorded for
audit and restricts session-only operations such as PAT creation, update, and rotation.
The shared-preview `client_credentials` grant is the one non-interactive exception: it can only mint
a scoped token for the configured seeded smoke WorkOS user, and it exists to exercise hosted Auth API
to Control Plane verification in smoke tests.

```
Door A: ID-JAG   ──┐
Door B: Anonymous ─┼──► /oauth2/token ──► resource-bound access token ──► resource verification
Door C: Device flow┘

Personal Access Token ──► MCP Worker (SESSION_STORE) ──► Control Plane (D1 + live membership ∩ grants)
SPLITCH_TOKEN in CLI  ──► Control Plane (SESSION_STORE + D1 + live membership ∩ grants)

Shared-preview smoke client_credentials ──► /oauth2/token ──► scoped smoke access token
```

## Door A: ID-JAG (agent-IdP-verified, paused)

Door A remains disabled and absent from authorization-server discovery and `auth.md`. The flow below
records the approved design for later activation; it is not an enabled runtime path.

**Endpoint:** `POST /agent/identity` on the auth-api Worker

**Request body:**

```
{
  id_jag: string,        // signed JWT from the agent's IdP
  requested_scopes?: string[]
}
```

**Validation steps (all must pass; fail loud on any failure):**

1. Decode the JWT payload, extract `iss` (issuer), and read `kid`/`alg` from the header
2. Look up `iss` in `trusted_idps` D1 table; reject with 401 if not found
3. Fetch JWKS from `trusted_idps.jwks_uri`; verify JWT signature
4. Assert `aud` matches splitch's auth-api origin
5. Assert `exp` not passed; assert `auth_time` freshness (default: within 5 min)
6. Assert `email_verified = true` (step 8 resolves the user by `email`, so
   phone-only verification is not sufficient)
7. Check `jti` replay cache (KV key `jti:{jti}`, TTL = exp - now); reject if seen
8. Resolve WorkOS user by `email`; create in WorkOS if first-seen. D1 stores membership references only.
9. Return: `{ identity_assertion: string, user_id: string }`

**Follow-up exchange at `/oauth2/token`:** presents `identity_assertion` and the selected protected
resource, then receives a short-lived access token whose `aud` is that exact resource. No refresh
token on the ID-JAG path. Every runtime target uses the RS256/JWKS trust contract in
[access-control-matrix.md](access-control-matrix.md).

## Door B: Anonymous / pre-claim

**Endpoint:** `POST /agent/identity` with no `id_jag` field (anonymous body)

**Flow:**

0. **Turnstile challenge before any row is created (ADR-0034).** This is a public, unauthenticated
   **write** surface that mints WorkOS users and D1 rows; per-IP rate limiting alone is defeated by IP
   rotation. Verify the Cloudflare Turnstile token server-side (siteverify; single-use; 300s expiry)
   before step 2. Reject on failure — no rows created.
1. Rate-limit per source IP **and a global ceiling** in app (default: 10 provisional creates per IP per
   hour, plus 10,000 provisional creates/hour). A SQLite Durable Object serializes both counters across
   every Worker isolate. Cloudflare Free also applies
   the verified short-window source-IP rule on exact path `/agent/identity`. It is not the authoritative
   one-hour cross-IP/global ceiling: host/method scoping and that global WAF control remain deferred until
   traffic justifies the paid plan (ADR-0034).
2. Create WorkOS user (unverified email placeholder)
3. Create provisional Org: `is_provisional = 1`, `demo_expires_at = now + 24h`
4. Create provisional App under the Org with `production` and `development` Environments
   (`register.ts`); this path differs from Control Plane App creation, which provisions `dev` and `prod`.
5. Issue `identity_assertion` scoped to `pre_claim_scopes = ["app:{app_id}:member"]`
6. Return: `{ identity_assertion, user_id, org_id, app_id, demo_expires_at }`

### Claim ceremony

**Endpoint:** `POST /agent/identity/claim` on the auth-api Worker (also `POST /claim` for human UI)

**Initiation request:**

```
{
  identity_assertion: string,   // the provisional assertion
  email: string,                // address to verify or link
  resource?: string             // exact protected resource; defaults to Control Plane
}
```

**OTP verification request:**

```
{
  identity_assertion: string,
  email: string,
  otp: string,                  // one-time password delivered to the user's email
  idempotency_key: string,      // caller-supplied; prevents double-claim on retry
  resource?: string             // must match initiation when provided
}
```

**Consent verification request:**

```
{
  identity_assertion: string,
  email: string,
  verification_id: string,      // returned with interaction_required
  idempotency_key: string,
  resource?: string             // must match initiation when provided
}
```

**Claim steps:**

1. Validate `identity_assertion`; assert provisional. Initiation first asks WorkOS whether the normalized email already belongs to a verified user. A free address is then assigned to the provisional WorkOS user and the email-verification code is sent; a collision creates only durable verification and consent state and returns `interaction_required` without mutating the provisional user.
2. D1 stores only SHA-256 identifier digests plus bounded TTL, attempt, one-use, consent, and idempotency state. It never stores an OTP or a hosted fixture code.
   The initiation row also stores the exact selected protected resource, using the Control Plane as
   the default. A legacy row without persisted resource authority cannot adopt a verifier-supplied
   resource and fails loud.
3. For a free address, WorkOS confirms the OTP. Its result is the email-ownership authority.
4. For an existing verified address, the existing AuthKit principal authenticates at the consent URL. The browser can approve or refuse with POST; no provisional WorkOS user email is changed in this branch.
5. The consent page is a dedicated Control Panel route. Its URL is built from the explicit `CONTROL_PANEL_ORIGIN`, never the Control Plane API origin. Its opaque browser session maps to a server-side WorkOS access JWT; the panel forwards that JWT only server-to-server. Auth API verifies its RS256 signature, configured issuer, `client_id`, expiry, and `sub` against WorkOS JWKS. The panel stores the WorkOS refresh token server-side and refreshes the JWT when it expires. The session ends when WorkOS refuses refresh due to its configured maximum session length or inactivity timeout, or when the panel reaches its absolute 30-day cap. Existing splitch membership is not an authorization input for this route.
6. After WorkOS verification or authenticated consent, one guarded D1 batch first acquires the still-provisional Organization only while the signed provisional User still has the matching Org and App memberships. Every membership mutation, state consumption, and idempotency insert is conditional on that acquisition. Retries after a pre-batch failure are safe.
7. Mint the access token for the canonical protected resource selected at initiation. The selected
   resource is part of the durable idempotency result, so retries cannot fall back to Control Plane
   or widen to another resource. Return: `{ access_token, user_id, org_id, app_id }`.

### Claim-state retention

The daily Control Plane scheduled reaper purges expired claim artifacts in bounded batches of 100
verifications. Consent attempts are deleted before their verification rows, and completed or abandoned
idempotency reservations use a five-minute in-flight lease that is extended to the full 24-hour replay
window only after completion. This lets a valid ceremony recover an abandoned reservation while keeping
completed retries stable before those verification rows become eligible for deletion.

### `interaction_required` error response

Returned when the claiming email maps to an existing verified user (account-takeover prevention).

```
{
  error: "interaction_required",
  error_description: string,
  consent_url: string,     // URL the real user must visit to approve linking
  consent_expires_at: string  // ISO 8601; consent link valid for 15 min
  verification_id: string     // opaque durable verification state to retry after approval
}
```

The agent must surface `consent_url` to the human. The human authenticates at that URL, approves or
refuses the link, and splitch transfers the provisional memberships only after approval. Approval and
refusal are one-use; an expired or consumed attempt fails closed. After approval, the agent retries the
claim with the returned `verification_id` and idempotency key; no fixture OTP is accepted for this branch.

### Provisional demo reaping

Cron Trigger Worker runs daily. Query:
`SELECT id FROM organizations WHERE is_provisional = 1 AND demo_expires_at < now()`

For each row: delete Apps under the Org (and their Environments), delete Org memberships, delete the
Org — all through the D1 data-access seam (app_id scoping enforced, never bypassed).

## Door C: Device flow (human at terminal / agent no-IdP fallback)

WorkOS device flow. Auth-issuer Worker exposes the standard `device_authorization` and `token`
endpoints. The caller's `client_id` must name a registered first-party public client
(`splitch-cli`); an unknown id fails `invalid_client` naming the id, and the caller's value is
**never** forwarded to WorkOS — every provider call authenticates as the one configured WorkOS
client. An App selector at login is **optional**: cold start is the first-class path
(quickstart.md step 1 — authenticate, then create the Org and App), and a login with no App mints
an unbound session token, which is exactly the authority `orgs list` / `orgs create` need.
Before creating a WorkOS device authorization, the Worker applies an independent Durable Object
ceiling of 10 requests per source IP per hour and 10,000 requests globally per hour. Rejected
requests never reach WorkOS.

**One approval, many rebinds.** An ordinary login's human approval mints a durable provider session. Each
access-token mint binds to at most one resource, resolved against live D1 membership keyed by the
WorkOS User at mint time — never against a WorkOS Organization grant, which personal AuthKit
sign-ins do not have. `grant_type=refresh_token` accepts an optional `app` or `org` selector (ID
or slug) to rebind the minted token to another resource the user's live membership allows;
`splitch use` and per-command scoping are rescopes, never re-logins. The single-binding token
model and the guard's Org/App co-scope checks are unchanged: a mint for a resource outside live
membership fails `invalid_grant`, and a grant's App selection cannot be widened while polling.
The binding is resolved **before** the provider is called: WorkOS refresh tokens are single-use, so
an unresolvable selector must fail the one request rather than burn the session.

A Control Plane token request may instead set `authorization=membership-wide-read`. This option is
mutually exclusive with `app` and `org`. It mints no selector scopes;
the Control Plane reconstructs the principal's complete live membership set from D1 on every
request. The route registrar accepts that structural grant only for `GET` and rejects every mutation
before its handler runs. Internal delegation carries the grant and request-live membership set,
binds only axes the surface registrar already authorized, and reruns Organization/App co-scope in
the owner Worker. The CLI caches wide authority separately from selector-bound authority.
Selector-free Flag listing requests `authorization=membership-wide-read` when refresh is required;
selector-scoped commands continue to mint selector-bound tokens.
Device-code exchange refuses wide authority when the grant has a selected App. Refresh may mint
wide authority for one request without changing the session's stored App default. The authorization
is refused for MCP resources, does not change token TTL, and uses the same session revocation check
as every other access token.

PAT issuance beyond the current access token's authority uses a separate, fresh browser approval.
Both `/oauth2/device_authorization` and device-code polling set `authorization: "pat-management"`,
without an App selector. Auth API seals that authorization into the device code, refuses changes
while polling before contacting WorkOS, and waits for browser approval. The resulting JWT has
`auth_door: "device_flow"`, empty scopes, a unique `jti`, the Control Plane audience, and a lifetime
of at most 300 seconds. This exchange neither creates nor updates a refresh session and returns no
refresh token. Refresh, identity-assertion exchange, and `client_credentials` refuse requests for
this authorization. The `membership-wide-read` flow and its ordinary refresh behavior are unchanged.

The CLI holds the step-up JWT in memory and sends it once in `Splitch-PAT-Authorization`, alongside
the original session's `Authorization` bearer. It never stores or prints either approval or PAT
secrets. The Control Plane independently verifies the approval's signature, issuer, audience, kind,
freshness, and matching subject. Only PAT create, update, and rotate accept that header; all bearer
routes refuse a step-up JWT. Consumption is single-use in D1, atomic with create or update. Rotation
claims approval and the current PAT/hash operation before any KV access, retains pending state on
failure, and recovers by revoking the PAT and tombstoning both hashes. Bounded scheduled cleanup
retains terminal records beyond approval expiry plus 24 hours and never ages out unresolved claims.
Neither authorization header enters logs. Missing or invalid approval returns `403 FORBIDDEN`
with guidance to rerun the same `splitch tokens` command to approve in the browser.

**Selector resolution is two-pass, ID before key.** An App ID is globally unique; an App key is
unique per Organization only, and any user may add another user to an Organization they own. So a
selector is matched against the canonical ID across every reachable App first, and only then
against keys, where a match count other than one fails `invalid_grant` and demands the ID. Without
that order, an attacker could key their own App `app_<victim App ID>` and capture a victim's rebind
by winning enumeration order. The ID-first pass is what closes this; it holds on its own, because an
App ID is the `apps` primary key and a duplicate key refuses rather than picks.

App keys accepted through `apps_create` are additionally constrained to the shared slug alphabet
(`SlugSchema`, no `_`), which is defence in depth rather than the load-bearing control: it is a
request-schema rule, not a storage invariant, so it does not describe every row. Door B's provisional
App is written through the repo seam with `key` set to its own App ID, and rows created before the
constraint were never migrated. Neither is attacker-chosen, but do not rely on "no stored key is
identifier-shaped" as a property.

`splitch use` applies the identical two-pass rule client-side; the two must not drift, and
`apps/cli/src/cli-context.test.ts` pins the client half against the same two attacks.

For ordinary sessions, Auth API stores only a hash of the provider refresh token plus its provider session ID, WorkOS
User grant (and Organization grant when one exists), and the canonical selected App ID or none.
Roles are never stored — the scope's role is reintersected with live membership at every mint.
Missing or changed authority, expired/revoked provider sessions, and removed membership fail
loud. The CLI stores the resulting **refresh token** in `~/.splitch/credentials.json`
(mode 0600, parent 0700); keychain support remains intended work. The MCP server does not touch disk or forward the client bearer; MCP clients present
their exact-resource access token on transport requests.

## Remote MCP browser OAuth

Remote MCP clients discover the WorkOS AuthKit issuer through the MCP server's
RFC 9728 Protected Resource Metadata. AuthKit supplies Client ID Metadata
Document support, Dynamic Client Registration for older clients, consent,
authorization code, S256 PKCE, refresh rotation, and token issuance. The
configured Resource Indicators are the exact MCP origins advertised by the
metadata endpoints; AuthKit stamps the selected value into the access token's
`aud` claim.

The MCP Worker verifies the AuthKit JWT against `${issuer}/oauth2/jwks`, exact
issuer, exact resource audience, expiry, and subject. It does not translate
AuthKit's OAuth `scope` claim into Splitch authority. Instead, its existing
Control Plane service binding carries a signed one-call delegation with an empty
scope list and a closed live-membership marker. After validating that
operation-, request-, body-, and replay-bound credential, the Control Plane
resolves the WorkOS User's complete current Organization and App memberships
from D1 and runs the existing route scope and co-scope gates. This keeps
membership lists out of headers, avoids the carried-scope count limit, and
prevents a provider token from carrying stale or invented Splitch tenant
authority.

## Personal Access Tokens (headless MCP and CLI)

A user-bound credential for machines that cannot finish browser sign-in. The CLI reads it from
`SPLITCH_TOKEN` and sends it directly to the Control Plane public bearer door. The MCP Worker
checks SESSION_STORE, then delegates with the `personal_access_token` door, token id, and secret
hash. Both paths share the Control Plane's authoritative D1 check and clamp the user's live
membership by the token's grants on every call. Revocation, expiry, rotation, and narrowing take
effect on the next call even if KV still holds an active entry. One exception to live App membership
lets an actor finish an App deletion they started; see
[endpoints-org-app.md](endpoints-org-app.md). Auth API `/oauth2/token` and
data-plane Workers refuse a PAT; it is never exchanged for a JWT.

The CLI uses no credential store or session fallback while `SPLITCH_TOKEN` is set. Its `context`
command reports configured grants and effective authority separately. Shape, grants, routes, and
CLI behavior are in
[personal-access-tokens.md](personal-access-tokens.md).

Session-only creation, update, and rotation may issue a finite PAT within the access token's own covered
`app:` or `org:` targets and role ceilings. Any permission requires write authority; a
`membership-wide-read` token can issue only `permissions: []`. An `all` grant, out-of-scope target,
higher role, permission over read-only authority, widening update, permanent issuance, or rotation
of a broad or permanent PAT requires the fresh, 300-second, single-use approval described above.
Strict narrowing and expiry shortening compare against the stored token and never require approval,
including when an existing permanent expiry is left unchanged during narrowing. These updates
remain session-only; a PAT bearer cannot update PATs. List, revoke, and
revoke-all remain open to every authenticated door of the owner. Logging out does not revoke PATs;
revoke and revoke-all are the explicit controls.

## Shared-preview smoke grant: client_credentials

**Endpoint:** `POST /oauth2/token` on the auth-api Worker

**Availability:** shared-preview only, and only when `SPLITCH_SMOKE_CLIENT_SECRET` is configured.
The grant is advertised in OAuth discovery only while enabled.

**Request body:**

```
{
  grant_type: "client_credentials",
  client_id: string,
  client_secret: string,
  resource?: string,
  scope?: string
}
```

**Flow:**

1. Reject unless the shared-preview smoke client is configured.
2. Compare `client_id` and `client_secret` against the configured smoke client.
3. Resolve the principal to `SPLITCH_SMOKE_USER_ID` (default `user_shared_preview_smoke`).
4. Use configured `SPLITCH_SMOKE_SCOPES`; an optional requested `scope` must be a subset.
5. Mint a short-lived resource-bound access token with `auth_door = "client_credentials"`. The
   Control Plane is the default resource; an explicitly requested MCP resource must exactly match the
   configured MCP origin or its `/mcp` endpoint.
6. The Control Plane verifies the Splitch access token with the RS256/JWKS trust contract in
   [access-control-matrix.md](access-control-matrix.md). No refresh token is issued.
7. For MCP smoke, use the Control Plane token to create a one-hour Personal Access Token through
   `POST /personal-access-tokens`. The test-scoped PAT has one `org:<smoke org id>` grant with
   `role: admin` and `permissions: ["write", "delete", "credentials", "members", "privacy"]`.
   App creation and Flag mutations require admin. The Organization grant covers the seeded App,
   so no additional App or `all` grant is needed. Its finite one-hour expiry and matching configured
   Organization owner scope keep issuance within the smoke access token's authority. The dark-launch
   journey mints its own PAT the same way with two grants on that Organization: `role: admin` with
   `["write", "credentials"]`, and `role: owner` with only `["delete"]`, because deleting the App it
   creates requires owner. That second grant also authorizes Organization deletion, which has no
   implementation today; narrow the grant before adding one.
8. Call MCP with the PAT. Hosted MCP verifies WorkOS AuthKit JWTs on its OAuth door, so a
   Splitch-issued `client_credentials` JWT, even with an MCP audience, is not an MCP credential.
   The PAT door delegates to the Control Plane with `authDoor: personal_access_token`, where live
   membership and PAT grants bound authority.
9. For CLI smoke, mint a separate one-hour PAT with an Organization read grant. Run the built CLI's
   `context` and `apps list --org <smoke org>` commands with `SPLITCH_TOKEN` and a temporary HOME,
   without a login file. Capture child output privately and refuse secret-bearing output before
   it can enter a report.
10. Revoke each PAT with the Control Plane token in teardown, including after failures. Failed
    revocation fails the test or the dark-launch phase. If a run is stopped before revocation, the
    summary reports cleanup as unproven with the PAT's non-secret id; expiry does not count as
    cleanup. Playwright traces are disabled because they capture PAT secrets, bearer headers and the
    panel login.

A PAT pass does not prove browser OAuth onboarding. `pnpm shared-preview:smoke:oauth` is the separate,
opt-in proof of the [remote MCP browser flow](#remote-mcp-browser-oauth): discovery, authorization code
with S256 PKCE for the exact MCP resource, an MCP call with the issued token, and refusal of an
altered or wrong-resource token. It reports `not_run` with the reason, and the proof stays pending,
while shared preview advertises the same AuthKit issuer as production.

This grant is not a production user or agent auth path. It exists to validate the hosted
Auth API to Control Plane trust contract, PAT-authenticated MCP delegation, and headless CLI access
with a seeded smoke Organization/App. PAT management accepts this preview-only smoke door only for
finite issuance within its own configured targets, roles, and write authority. It cannot obtain or
present `pat-management`, so an `all` grant or `never` expiry is refused before a PAT write. Cleanup
needs no approval, and production remains unchanged with this grant disabled. See
[personal-access-tokens.md](personal-access-tokens.md).

## Sources

- [../../adr/0022-agent-and-human-auth-via-auth-md-one-principal-three-doors.md](../../adr/0022-agent-and-human-auth-via-auth-md-one-principal-three-doors.md)
- [../../adr/0021-organization-is-the-account-tier-above-app-personal-orgs-enterprise-as-siblings.md](../../adr/0021-organization-is-the-account-tier-above-app-personal-orgs-enterprise-as-siblings.md)
- [../../adr/0018-identity-and-operational-state-in-d1-hot-validation-in-kv-audit-in-tinybird.md](../../adr/0018-identity-and-operational-state-in-d1-hot-validation-in-kv-audit-in-tinybird.md)
- [../../adr/0027-environment-is-a-first-class-axis-under-app.md](../../adr/0027-environment-is-a-first-class-axis-under-app.md)
- [../../adr/0034-edge-abuse-controls-are-a-cloudflare-enforced-product-contract.md](../../adr/0034-edge-abuse-controls-are-a-cloudflare-enforced-product-contract.md)
