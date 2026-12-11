# Cloudflare integration Worker: durable local evaluation

`@splitch/cloudflare` is the first-party Worker deployed into a customer's Cloudflare account. One
deployment is bound to one Splitch Environment. Application Workers call it through service-binding
RPC, so no evaluation crosses the public Internet.

## Customer setup

The customer installs `@splitch/cli`, `@splitch/cloudflare`, and Wrangler 4, exports the Environment's
API Key under the exact `SPLITCH_API_KEY` name, authenticates Wrangler, and runs:

```bash
npx splitch cloudflare setup --env production
```

Setup prefers the application's own `wrangler` package and runs it under the current Node binary,
falling back to `wrangler` on `PATH`. It never shells out to a package-manager `exec` shim, so npm,
pnpm, yarn, and bun behave identically, and a global Wrangler install still works.

The command fails before mutation if the API Key, application `wrangler.jsonc`, Wrangler 4 session,
or Cloudflare account is unavailable. It then:

1. creates `.splitch/cloudflare/production/wrangler.jsonc` with the package's tested compatibility date,
   `nodejs_compat`, Workers Logs and traces, the `SPLITCH_STATE` Durable Object binding, and the V1
   SQLite migration;
2. generates an installation UUID and 32-byte integration secret using Web Crypto;
   the mode-`0600` local state file is excluded through `.gitignore`;
3. deploys `@splitch/cloudflare/worker` as `splitch-config-<app>-production` (derived from the
   application `wrangler.jsonc` `name`, or an explicit `--worker-name` starting with
   `splitch-config-`) through Wrangler, first refusing if a Worker with that name already exists
   for a different installation;
4. writes `SPLITCH_API_KEY` and `SPLITCH_PUSH_SECRET` as Wrangler secrets through stdin;
5. waits, for up to 60 seconds, until an unsigned POST to the configuration path earns the integration
   Worker's own `401`, because a just-created `workers.dev` hostname answers Cloudflare's `404` until
   its route propagates;
6. registers the deployment URL and secret through the API-Key integration route;
7. waits, for up to 12 minutes, until `appliedEnvironmentVersion === environmentVersion`, printing
   each new delivery error while a delivery is pending, failing with the latest delivery error once
   no delivery is left pending, and naming it if the wait runs out. The 12 minutes cover the
   control plane's 10-minute `404` window plus its last dispatcher tick, because the push can run
   from a colo that sees the route minutes later than setup's own check did;
8. adds `{ binding: "SPLITCH", service: "splitch-config-<app>-production" }` to the application's
   selected Wrangler environment and runs `wrangler types`.

Setup regenerates your App's types without `--env`, passing the application config and every
integration config it binds, relative to the App:
`wrangler types --config wrangler.jsonc --config .splitch/cloudflare/production/wrangler.jsonc`.
Every Wrangler environment keeps its interface, and a binding only some environments declare stays
optional. Setup reports that exact command as `typesCommand`; put its `--config` arguments in your
App's own types script, or the next plain `wrangler types` turns `SPLITCH` back into an untyped
`Fetcher`. Commit `.splitch/cloudflare/<env>/wrangler.jsonc` and `worker.ts` so CI generates the same
types; only `state.json` stays ignored. `remove` regenerates types only when it deleted a binding.

The binding goes into the Wrangler environment named like the Splitch Environment key
(`env.production.services` above), or into top-level `services` when the config declares no `env`
block. When the names differ, pass `--wrangler-env`:

```bash
npx splitch cloudflare setup --env dev --wrangler-env preview
```

That deploys `splitch-config-<app>-dev` and binds it in `env.preview`. A named Wrangler environment
must exist; setup never falls back to top-level `services`. When an application keeps its default
environment at the top level of `wrangler.jsonc` alongside named `env` blocks (for example,
production at top-level `services` plus `env.preview`), pass `--top-level`:

```bash
npx splitch cloudflare setup --env production --top-level
```

`--top-level` cannot be combined with `--wrangler-env`. Pass `--worker-name <name>` (starting with
`splitch-config-`, at most 63 characters) to choose an explicit integration Worker name. The state
file records the binding and Worker name, so `status`, `remove`, and reruns use them, and a rerun
with a different `--wrangler-env`, `--top-level`, or `--worker-name` fails instead of moving the
binding or switching Workers.

`remove` still works after that Wrangler environment is deleted or the config gains an `env` block.
It refuses, naming each location, while any other binding still points at the integration Worker.
When a recorded named Wrangler environment no longer exists in the config, `setup` and `status` fail
and tell you to run `remove` first.

An exact rerun discovers and repairs the existing installation, including retrying a terminal
delivery of the current Environment version. Reusing the Environment name for a
different API Key, Cloudflare account, endpoint, or secret fails `IDEMPOTENCY_KEY_CONFLICT`.

`splitch cloudflare status --env production` returns the Worker name, endpoint, installation state,
current Environment version, applied version, pending delivery count, and latest bounded error.
`splitch cloudflare remove --env production` first revokes Splitch delivery, then removes the service
binding and integration Worker. It never deletes an unrelated Worker or untracked file.

## Application API

Wrangler-generated types make `env.SPLITCH` a typed service binding. The public RPC surface is:

```ts
interface SplitchCloudflareService {
  evaluate(flagKey: string, context: CloudflareEvaluationContext): Promise<VariantValue>;
  evaluateDetails(
    flagKey: string,
    context: CloudflareEvaluationContext,
  ): Promise<CloudflareResolutionDetails>;
  status(): Promise<CloudflareRuntimeStatus>;
}
```

`CloudflareEvaluationContext` follows the root SDK context except for required retry identity: `targetingKey` is required, `idType` defaults to `user`,
`attributes` defaults to `{}`, `defaultValue` defaults to `false`, and `idempotencyKey` is required.
The same call handles ordinary Flags, Targeting Rules, baseline rollouts, live Experiments, and
holdover replay. There is no `remote`, `experiment`, `sendExposure`, or fallback option.

`evaluate` returns `details.value`. `evaluateDetails` returns OpenFeature Resolution Details. Both
are Exposure-bearing accessors because an application RPC is an explicit encounter. Setup and health
checks use `status`, never an evaluation accessor.

## Durable state

The `SplitchState` SQLite Durable Object owns these tables:

- `integration`: installed App, Environment, installation ID, snapshot version, and state;
- `snapshot`: one strict complete configuration payload;
- `assignments`: one held Variant per `(experimentId, idType, targetingKeyHash)`;
- `evaluation_claims`: caller idempotency key, request fingerprint, and complete result;
- `exposure_outbox`: retry-stable Exposure payload and bounded delivery state;
- `push_claims`: accepted configuration delivery IDs.

The targeting key hash uses an installation-local HMAC key stored only in Durable Object storage.
The raw Targeting Key exists in a pending Exposure row only until the row is accepted, terminal, or
24 hours old. Terminal rows erase Entity data and retain the complete bounded error. Evaluation
claims, accepted push claims, and terminal Exposure metadata expire after 30 days, matching the
Convex integration retention policy; pending Exposure rows are never removed by retention cleanup.

An Evaluation transaction reads the current snapshot and local Assignments, resolves through
`@splitch/evaluation-core`, writes a new holdover and Exposure row when required, records the
idempotency result, and schedules the outbox alarm. Reusing an idempotency key with different input
fails loud. Retrying identical input returns the stored result and creates no second Exposure.

## Configuration push

The Worker's only public route is:

```text
POST /integrations/splitch/configuration
Splitch-Delivery-Id: <uuid>
Splitch-Timestamp: <unix-seconds>
Splitch-Signature: v1=<hex HMAC-SHA256(timestamp + "." + deliveryId + "." + exact-body)>
```

The body is the strict complete `ConfigSnapshot`. The Worker accepts at most five minutes of clock
skew, compares fixed-size signature digests in constant time, follows no redirects, and buffers only
the contract-bounded snapshot body. A valid delivery is applied before `204`; invalid auth is `401`,
invalid input is `400`, scope mismatch is `403`, and an older or duplicate version is an idempotent
`204`.

The Worker has no general proxy route, CORS surface, dashboard, or customer-authored callback. The
integration secret authenticates only Splitch configuration pushes. The Splitch API Key is used only
for server Exposure delivery.

## Exposure delivery

The Durable Object alarm processes at most 25 due rows and sends each row in a one-item batch to
`POST /api/integrations/cloudflare/exposures`. Splitch verifies installation scope, immutable Run
configuration hash, Evaluation Context, and resolved Variant before accepting the Exposure. A stable
Exposure ID makes retry idempotent.

`408`, `429`, `5xx`, transport failure, and retryable per-item rejection retry with capped
deterministic jitter. Other `4xx`
responses become terminal. Accepted and deduplicated rows are deleted. A row older than 24 hours
becomes terminal and erases its Targeting Key and attributes.

## Failure behavior

- No installed snapshot returns `PROVIDER_NOT_READY` with `reason: ERROR`.
- A malformed or cross-scope snapshot is rejected without replacing good state.
- A stored snapshot below the announced minimum returns `reason: STALE`.
- A missing Flag returns `FLAG_NOT_FOUND` with `reason: ERROR`.
- Any failed resolution returns the caller's Default Variant only with explicit error metadata and a
  structured error log.
- Exposure delivery failure does not alter the resolved Variant or lose the durable outbox row.

## Done

- A clean fixture runs setup against local Wrangler, generates valid binding types, and evaluates an
  ordinary Flag and a live Experiment through the same service-binding method.
- Tests prove snapshot signature, replay, scope, monotonic version, and malformed-body handling.
- Tests prove atomic holdover, idempotency conflict, Exposure outbox creation, alarm retry, and
  verified server ingest.
- A shared-preview journey changes a Flag and a live Run, observes the new Environment version
  without polling, and confirms `environmentVersion === appliedEnvironmentVersion`.

## Sources

- [ADR-0050](../../adr/0050-cloudflare-workers-use-a-customer-owned-durable-integration-worker.md)
- [Cloudflare Worker RPC](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/rpc/)
- [Cloudflare Durable Object SQLite](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)
- [convex-component.md](./convex-component.md), [provider-port.md](../evaluation/provider-port.md)
