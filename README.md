<div align="center">

<img src="apps/marketing/public/brand/splitch-mark.png" alt="splitch" height="48" />

# splitch

**Control what ships. Learn what works.**

Turn features on or off without redeploying your app. Run A/B experiments to measure how
changes affect your users, like comparing feedback on a cheaper model against the one you
use today. Built for agents: once authenticated and set up, your coding agent can manage
Flags and Experiments through MCP or the CLI.

[splitch.dev](https://splitch.dev) · [Quickstart](https://splitch.dev/quickstart) · [Docs](https://splitch.dev/docs) · [Control Panel](https://app.splitch.dev) · [Architecture](https://specs.splitch.dev) · [llms.txt](https://splitch.dev/llms.txt)

[![CI](https://github.com/zaks-io/splitch/actions/workflows/ci.yml/badge.svg)](https://github.com/zaks-io/splitch/actions/workflows/ci.yml)
[![npm @splitch/sdk](https://img.shields.io/npm/v/@splitch/sdk.svg?label=%40splitch%2Fsdk)](https://www.npmjs.com/package/@splitch/sdk)
[![npm @splitch/cli](https://img.shields.io/npm/v/@splitch/cli.svg?label=%40splitch%2Fcli)](https://www.npmjs.com/package/@splitch/cli)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/zaks-io/splitch/badge)](https://scorecard.dev/viewer/?uri=github.com/zaks-io/splitch)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE.md)

</div>

> **Alpha.** The hosted platform, CLI, SDK, and first-party Convex and Cloudflare packages
> are live and published to npm. APIs may still change before 1.0.

[What it is](#what-it-is) · [Quickstart](#quickstart) · [Packages](#packages) · [Using it from an agent](#using-it-from-an-agent) · [Examples](#examples) · [Documentation](#documentation) · [Repository layout](#repository-layout) · [Local development](#local-development) · [Security](#security) · [Contributing](#contributing) · [License](#license)

## What it is

splitch is an open-source feature-flag and A/B experimentation platform built on Cloudflare
Workers where an AI agent has the same capability a person does. The Control Panel, the CLI,
and the remote MCP server are thin skins over one Zod-first route contract. A CI parity
check fails the build if a control-plane operation exists as a CLI command but not as an MCP
tool, or the other way round, unless the gap is recorded as a reviewed exception.

- **One evaluation call.** `evaluate()` resolves a Variant at the edge and, while an
  Experiment Run is live, fires the Exposure that experiment analysis counts. No local
  config file to sync; first-party local evaluation packages are available for Convex and
  Cloudflare Workers when you want zero-network reads.
- **Fail-loud, always.** A failure is never disguised as a plausible default. Every error
  carries a stable code with a page at `https://splitch.dev/docs/error/{code}`.
- **Flags and experiments in one model.** A Flag resolves through its Targeting Rules, then
  a baseline Percentage Rollout, then its Default Variant. Attach an Experiment when you
  want to _measure_ the change rather than just serve it: while a Run is live, it assigns
  Entities randomly and sticks each one to their Variant.
- **Statistics you can act on.** Runs default to always-valid sequential intervals, so
  checking results early does not inflate false positives; a fixed horizon is opt-in. CUPED
  variance reduction, SRM checks, false-discovery-rate control across a Run's decision
  Metrics, and Guardrail checks are built in. Each Run freezes its analysis version at Start,
  so a later engine change never re-decides it.
- **Built for scale.** KV serves reads, per-Entity Durable Objects serialize first-touch
  writes, and Exposures and Metric Events reach Tinybird through queue-backed microbatches.

### Why "splitch"

**Split** testing and a feature **switch**, fused into one word, because they are one
product here. A Flag decides what a user sees; a Run measures whether it mattered. The logo
mark cuts the name at the pipe, `split|ch`, into the two arm colors: cobalt for Control,
chartreuse for Treatment. That same divided track is the allocation slider in the panel and
the series colors on the results plot. The mark is the product, not decoration.

## Quickstart

The full path from zero to a resolving Flag lives at
**[splitch.dev/quickstart](https://splitch.dev/quickstart)**. Prerequisites: **Node.js 24+**.

**1. Install the CLI and authenticate** (or run one-off with `npx @splitch/cli`):

```bash
npm install --global @splitch/cli
splitch login
```

**2. Create an App and a Flag.** Creating an App auto-provisions `dev` and `prod`
Environments plus a Client Key for each. `dev` allows every change; `prod` has a Policy that
makes gated writes such as `flag-config update` require `--confirm`. Flag lifecycle defaults
to `release` owned by you and expiring in 90 days (override with `--lifecycle-class`,
`--owner`, and `--expires-at`).

```bash
splitch orgs create --name "My Org" --json
splitch apps create --org <orgId> --name "My App" --json
splitch use --app my-app --env dev

splitch flags create --key new-checkout --variants on,off --json
splitch flag-config update new-checkout --enabled true --rollout 100 --json
```

**3. Verify before you write any code.** This is a real data-plane round trip on the same
credential your app will hold, and it fires no Exposure:

```bash
splitch flags verify new-checkout --targeting-key test-user-1 --json
# { "value": true, "variantName": "on", "reason": "SPLIT" }
```

A `reason` of `DISABLED` means the Flag Configuration is still off; `DEFAULT` means it is
enabled with no rollout and no live Run. Neither is a wiring problem.

**4. Install and wire the SDK.** Grab the public Client Key with `splitch client-key get`
and paste its `keyMaterial` (`pk_...`) value:

```bash
npm install @splitch/sdk
```

```ts
import { createSplitchClient } from "@splitch/sdk";

const splitch = createSplitchClient({ clientKey: "pk_..." });

const enabled = await splitch.evaluate("new-checkout", {
  targetingKey: user.id,
  defaultValue: false,
});
```

Verify proves the wiring. Once you attach and Start an Experiment Run on the Flag, the first
real `evaluate()` from your deployed app records an Exposure and flips the Environment's
status to "first Exposure received."

## Packages

| Package                                      | npm                                                                                                               | What it's for                                                                            |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| [`@splitch/sdk`](packages/sdk)               | [![npm](https://img.shields.io/npm/v/@splitch/sdk.svg)](https://www.npmjs.com/package/@splitch/sdk)               | Evaluate Flags and send Metric Events from servers, browsers, and edge runtimes.         |
| [`@splitch/cli`](apps/cli)                   | [![npm](https://img.shields.io/npm/v/@splitch/cli.svg)](https://www.npmjs.com/package/@splitch/cli)               | The `splitch` command: manage the whole control plane with stable JSON output.           |
| [`@splitch/convex`](packages/convex)         | [![npm](https://img.shields.io/npm/v/@splitch/convex.svg)](https://www.npmjs.com/package/@splitch/convex)         | First-party Convex Component for synced local evaluation inside queries and mutations.   |
| [`@splitch/cloudflare`](packages/cloudflare) | [![npm](https://img.shields.io/npm/v/@splitch/cloudflare.svg)](https://www.npmjs.com/package/@splitch/cloudflare) | Customer-owned Worker for durable local evaluation through a Cloudflare service binding. |

Other packages and apps in the workspace are internal to the platform and not published on
their own. The typed control-plane client ships inside `@splitch/sdk/control-plane`.

`@splitch/sdk` entry points:

| Import                          | What it's for                                                                                   | Optional peer             |
| ------------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------- |
| `@splitch/sdk`                  | Server client: evaluate, peek, verify, precompute, and send Metric Events (`track`, `activate`) | none                      |
| `@splitch/sdk/browser`          | Browser client hydrated once, then synchronous reads with a batched Exposure queue              | none                      |
| `@splitch/sdk/react`            | `SplitchProvider`, `useFlag`, `useFlagDetails`, `useSplitchClient`                              | `react` 18 or 19          |
| `@splitch/sdk/sentry`           | `sentryResolutionReporter` feeding Flag values into Sentry's feature-flag context               | `@sentry/core` 10 or 11   |
| `@splitch/sdk/openfeature`      | `SplitchOfrepProvider`, an OpenFeature server Provider over OFREP                               | `@openfeature/server-sdk` |
| `@splitch/sdk/control-plane`    | Typed control-plane client and Zod contracts, the same ones the CLI and MCP server use          | none                      |
| `@splitch/sdk/local-evaluation` | Snapshot schemas and the pure evaluator behind `@splitch/convex`                                | none                      |

### Using the SDK

```ts
// Server: one call per evaluation; fires an Exposure when an Experiment Run is live.
const enabled = await splitch.evaluate("new-checkout", {
  targetingKey: user.id,
  defaultValue: false,
});

// Whole page in one round trip: no Exposure, safe to serialize into SSR HTML. It echoes
// the Evaluation Context, so pass only attributes you are willing to publish.
const precomputed = await splitch.evaluateAll({ targetingKey: user.id });
```

```ts
// Browser: fetch once, then read Flags synchronously with zero per-read network.
import { createSplitchBrowserClient } from "@splitch/sdk/browser";

const splitch = createSplitchBrowserClient({
  clientKey: "pk_...",
  context: { targetingKey: user.id },
  bootstrap: precomputed, // optional server evaluateAll result
});
await splitch.init();
const on = splitch.evaluate("new-checkout", false);
```

```tsx
// React: one Flag per hook, so a change re-renders only its own subscribers.
import { SplitchProvider, useFlag } from "@splitch/sdk/react";

<SplitchProvider client={splitch}>
  <Checkout />
</SplitchProvider>;

function Checkout() {
  const enabled = useFlag("new-checkout", false);
  return enabled ? <NewCheckout /> : <CurrentCheckout />;
}
```

Construct a client with **exactly one** credential (`clientKey` or `apiKey`; zero or both
throws `SDK_CREDENTIAL_CONFIGURATION_INVALID`). Which methods fire an Exposure and which
credential each requires:

| Server method     | Fires an Exposure | Credential                                           |
| ----------------- | ----------------- | ---------------------------------------------------- |
| `evaluate`        | yes               | Client Key only                                      |
| `evaluateDetails` | yes               | Client Key only                                      |
| `peekVariant`     | no                | API Key with `data-plane:evaluate`                   |
| `verify`          | no                | Client Key, or an API Key with `data-plane:evaluate` |
| `evaluateAll`     | no                | Client Key, or an API Key with `data-plane:evaluate` |
| `track`           | no                | Client Key, or an API Key with `data-plane:write`    |
| `activate`        | no                | Client Key, or an API Key with `data-plane:write`    |

`activate` records a Metric Event like `track` and also materializes an Activation for every
matching live Run. See [methods](https://splitch.dev/docs/sdk/methods) and
[credentials](https://splitch.dev/docs/sdk/credentials). The short rule: the public Client
Key (`pk_...`) evaluates from browsers, mobile apps, and servers alike; the secret API Key
(`sk_...`) stays on servers for diagnostics (`peekVariant`) and scoped writes, and cannot
call `evaluate` or `evaluateDetails`.

For local evaluation inside a host runtime, see the
[`@splitch/convex`](packages/convex/README.md) and
[`@splitch/cloudflare`](packages/cloudflare/README.md) package guides.

## Using it from an agent

**MCP.** Point an MCP client at **`https://mcp.splitch.dev`** and authenticate in-band over
the OAuth handshake (or pass a Personal Access Token via `Authorization: Bearer` in headless
environments). Nothing to install:

```bash
claude mcp add --transport http splitch https://mcp.splitch.dev
```

The server exposes one typed tool per control-plane route, plus `context_use` to select an
App and Environment. The reviewed CLI-only exceptions are `flags verify` (MCP agents use
`flags_test_eval`), `tokens` (Personal Access Token management is restricted to the human
CLI by design), and `cloudflare` (`setup`, `status`, and `remove`, which drive local
Wrangler configuration with an Environment API Key). The server also ships:

- Guided prompts: `onboard_new_app`, `ship_a_flag`, `run_an_experiment`, `end_a_run`,
  `recover_from_error`, `diagnose_setup`.
- Read-only resources: `splitch://context` (the glossary), `splitch://quickstart`,
  `splitch://auth` (sign-in paths and scope widening), `splitch://active-context` (the
  session's selected App and Environment), `splitch://capabilities` (the tools the current
  token can call).

**CLI plus skill.** Coding agents with a shell can drive the `splitch` CLI instead. Install
the [splitch skill](skills/splitch/SKILL.md) so the agent knows the workflow:

```bash
npx skills add https://github.com/zaks-io/splitch/tree/main/skills/splitch
```

### The CLI

Every command takes `--json` for a single machine-readable document, and `--help` lists the
exact flags it accepts. Unknown flags are rejected. The command groups:

| Area                     | Commands                                                                                                                                                                                    |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Session                  | `login`, `logout`, `use`, `context`, `health`, `tokens` (Personal Access Tokens)                                                                                                            |
| Organizations and access | `orgs`, `organization-members`, `organization-usage`, `app-members`, `app-audit`                                                                                                            |
| Apps and Environments    | `apps`, `envs` (including `sync` for Temporary Environments), `env-policy`, `client-key`, `api-keys`, `app-attention-rollup`                                                                |
| Flags                    | `flags` (including `promote`, `test-eval`, `verify`), `flag-variants`, `flag-config`, `flag-targeting-rules`, `segments`, `flag-changes`                                                    |
| Flag lifecycle           | `stale-flags`, `expired-flags`, `flag-inventory-health`, `flag-removal`                                                                                                                     |
| Experiments              | `experiment plan`, `experiments`, `runs`, `experiment-results`, `metrics`, `event-definitions`, `event-definition-versions`, `conclusion-promotion-requests`, `environment-exposure-status` |
| Approvals                | `approval-requests`, `approval-request-reviews`                                                                                                                                             |
| Integrations             | `cloudflare` (`setup`, `status`, `remove`), `cloudflare-installations`, `convex-installations`, `sentry-installations`, `sentry-secret-rotations`, `integration-deliveries`                 |

Full reference: [splitch.dev/docs/cli](https://splitch.dev/docs/cli).

## Examples

- [`examples/convex`](examples/convex): a Convex app mounting `@splitch/convex` end to end
  (install, config sync, query peeks, transactional mutation Exposures, uninstall).
- [`examples/sentry`](examples/sentry): both halves of the Sentry integration (Flag change
  tracking webhooks and the `@splitch/sdk/sentry` resolution reporter).
- [`fixtures/ssr-sdk-consumer`](fixtures/ssr-sdk-consumer): framework-neutral Node SSR plus
  browser hydration from an `evaluateAll` bootstrap.
- [`fixtures/convex-sdk-consumer`](fixtures/convex-sdk-consumer): calling `@splitch/sdk`
  from Convex actions and HTTP actions.

## Documentation

**Public docs** (for using the hosted platform; append `.md` to any page for plain Markdown):

- [Quickstart](https://splitch.dev/quickstart): zero to a resolving Flag
- [Flags](https://splitch.dev/docs/flags): Flag Configuration, Percentage Rollouts, Targeting Rules
- [CLI](https://splitch.dev/docs/cli): every command, exit codes, and flags
- [Code agents](https://splitch.dev/docs/code-agents): implement Control Panel changes in a consumer repo
- [SDK guide](https://splitch.dev/docs/sdk/install): install, credentials, methods, Node, browser, React, Convex, Cloudflare Workers, Sentry, OpenFeature
- [Error catalog](https://splitch.dev/docs/errors): every error code, its cause, and its fix
- [Architecture](https://specs.splitch.dev): interactive LikeC4 diagrams of Workers, journeys, data flows, and schemas
- [llms.txt](https://splitch.dev/llms.txt): machine-readable docs index for agents

**Repository docs** (for working on splitch):

- [`docs/vision.md`](docs/vision.md): the north star, audience, and tie-breakers
- [`CONTEXT.md`](CONTEXT.md): the glossary and ubiquitous language (start here)
- [`packages/architecture/README.md`](packages/architecture/README.md): the LikeC4 architecture model and node test-health CLI (`pnpm arch`)
- [`docs/spec/`](docs/spec/): the implementation source of truth
- [`docs/adr/`](docs/adr/): Architecture Decision Records explaining why each decision was made
- [`docs/architecture/`](docs/architecture/): seam-by-seam architecture narratives
- [`AGENTS.md`](AGENTS.md): how coding agents work in this repo

## Repository layout

```text
apps/
  auth-api/            OAuth device flow, ID-JAG, anonymous bootstrap and claim, JWKS
  control-plane-api/   Authenticated management API: Flags, Experiments, approvals,
                       Promotion, integrations, privacy jobs
  evaluation-api/      Data-plane Worker: evaluate, evaluateAll, peek, verify, OFREP
  event-ingest-api/    Append-only Exposure and Metric Event intake, queued into Tinybird
  analysis-api/        Statistical results over Tinybird; reachable only by service binding
  mcp-server/          Remote MCP server (mcp.splitch.dev)
  control-panel/       The web app (app.splitch.dev), TanStack Start on Workers
  marketing/           Marketing site, public docs, llms.txt, agent skill (splitch.dev)
  cli/                 @splitch/cli
packages/
  sdk/                 @splitch/sdk
  convex/              @splitch/convex
  cloudflare/          @splitch/cloudflare
  architecture/        LikeC4 interactive architecture model (specs.splitch.dev)
  contracts/           Zod schemas and the route registry: the source of truth for every surface
  control-plane-sdk/   Typed control-plane client shared by the panel, CLI, and MCP server
  evaluation-core/     Pure assignment and resolution logic
  stats/               The statistics engine
  db/                  Drizzle schema, repositories, and D1 migrations
  privacy/             Salts, pseudonymous identity keys, scrubbing
  worker-runtime/      Shared Worker routing, auth, idempotency, rate limits
  observability/       Sentry wiring and scrubbed logging
  bounded-body/        Size-capped request body reader
  ui/                  Shared React components and theme
  repo-lint/           Publishing and release policy checks
infra/tinybird/        Tinybird datasources, pipes, and tests
skills/splitch/        The public agent skill
e2e/, tests/           Playwright suites for the panel, local fleet, and shared preview
docs/, scripts/, fixtures/, examples/, assets/
```

## Local development

Requires **Node.js 24+** and **pnpm 11.8** (`corepack enable` picks up the pinned version
from `package.json`).

```bash
pnpm install
pnpm dev:panel      # seeded, sign-in-ready Control Panel + all 6 API Workers at http://127.0.0.1:18800 (no WorkOS)
pnpm dev            # every Worker (wrangler) and frontend (vite) as separate processes, in parallel
pnpm dev:api        # just the API Workers and the MCP server
pnpm --filter @splitch/architecture dev  # live LikeC4 architecture diagram preview
pnpm test           # the full test suite
pnpm verify:push    # the push gate (lint, typecheck, knip, format, secrets, D1 migrations, Tinybird)
```

Lefthook runs `verify:commit` on commit and `verify:push` on push; see
[`docs/spec/platform/local-quality-gates.md`](docs/spec/platform/local-quality-gates.md).
The hooks need [`gitleaks`](https://github.com/gitleaks/gitleaks) on your `PATH`, and
`verify:push` also needs the Tinybird CLI (`tb`) with Docker for its Tinybird Local tests.
CI runs the larger `verify:ci` gate.

`dev:panel` hosts the Control Panel and all six API Workers in one local Cloudflare runtime.
They share D1, KV, Durable Objects, and Queues without separate processes competing for the
same SQLite files. Sign in at `/__dev/login` as an Owner, Member, or Newcomer. For API
requests, use `http://127.0.0.1:18800/__dev/services/<service>` where `<service>` is
`control-plane`, `analysis`, `evaluation`, `event-ingest`, `auth`, or `mcp`. It also exposes
the usual loopback API ports through lightweight proxies.

Prefer `dev:panel` when you need more than one Worker. It holds the whole stack in about
2.5 GiB, while `pnpm dev` starts a Wrangler, esbuild, and two workerd processes per Worker
and needs roughly 8 GiB. Vite dev servers run through
[`scripts/vite-dev.mjs`](scripts/vite-dev.mjs), which caps Rolldown's native thread pools
and asks workerd's V8 to favor memory. Set `ROLLDOWN_WORKER_THREADS`, `RAYON_NUM_THREADS`,
`MIMALLOC_PURGE_DELAY`, or `MINIFLARE_WORKERD_V8_FLAGS` yourself to override them.

This mode uses fixture identity sessions and a local analytics HTTP fixture; it does not
call WorkOS or hosted Tinybird. Analytics fixtures are deterministic, so newly ingested
events do not change the displayed Experiment Results. Run `pnpm tinybird:local` to validate
the real Tinybird datasources and Pipes using Docker. That validator owns a machine-wide,
temporary Tinybird Local container; it stops and removes the container after validation.

Panel state resets on startup. The fleet uses fixed internal ports and shares its state
directory with the panel E2E suite, so run one fleet or panel E2E suite at a time on one
machine. `--port` changes only the sign-in gateway port.

To point the CLI at a local stack instead of hosted splitch:

```bash
export SPLITCH_PLATFORM_TARGET=local
```

The entire platform source is Apache 2.0 and targets Cloudflare Workers (D1, KV, Durable
Objects, Queues), Tinybird, and WorkOS. See
[`docs/spec/platform/deployment-pipeline.md`](docs/spec/platform/deployment-pipeline.md)
for how the hosted deployment pipeline is wired.

## Security

Security is an enforced product contract, not an afterthought. See
[`docs/spec/platform/security-model.md`](docs/spec/platform/security-model.md) for the trust
boundaries and threat model, and [`SECURITY.md`](SECURITY.md) for the full disclosure policy
and CI control list.

**Reporting a vulnerability:** please do not open a public issue. Report privately through
GitHub's [Private Vulnerability Reporting](https://github.com/zaks-io/splitch/security/advisories/new)
or email `security@zaks.io`.

Enforced on every pull request and push to `main`: gitleaks secret scanning, `pnpm audit` at
high severity, `pnpm` install-time supply-chain quarantine (`minimumReleaseAge: 4320`,
`blockExoticSubdeps`), full commit-SHA pinning on every third-party GitHub Action,
Harden-Runner egress auditing, and the full contract and correctness gate. Semgrep,
OSV-Scanner, Trivy, and OpenSSF Scorecard run daily and upload SARIF results to the Security
tab. CodeQL is parked and runs only on manual dispatch. Scheduled operational scanner
failures fail their jobs and open a deduped tracking issue; manually dispatched runs fail on
operational errors without opening an issue. The security workflow has no pull-request or
push trigger, so it does not gate merges yet; making those scanners gate pull requests waits
on a one-time audit of the final dependency set. [`SECURITY.md`](SECURITY.md) lists exactly
what runs and what does not.

## Contributing

Bug reports, feature requests, and questions are welcome in
[GitHub Issues](https://github.com/zaks-io/splitch/issues). Before opening a pull request
beyond a small fix, open an issue first and read [`CONTRIBUTING.md`](CONTRIBUTING.md),
[`CONTEXT.md`](CONTEXT.md), and [`docs/vision.md`](docs/vision.md).

Pull requests from forks run the same required `Verify` check without repository secrets.
Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/). If you
are working with a coding agent in this repository, start at [`AGENTS.md`](AGENTS.md).
Participation is governed by the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

[Apache License 2.0](LICENSE.md). See [`NOTICE.md`](NOTICE.md) for attribution. The hosted
splitch service is operated by [Zaks.io, LLC](https://zaks.io/).
