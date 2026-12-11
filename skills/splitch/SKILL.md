---
name: splitch
description: Operate and integrate Splitch feature flags and A/B experiments. Use when a project uses Splitch or a request involves Splitch Apps, Environments, Flags, Variants, Targeting Rules, Experiment Runs, Exposures, Metrics, credentials, SDK integration, or control-plane state. Prefer the Splitch CLI over browser automation.
---

# Splitch

Splitch is unified feature flags and A/B experimentation built for agents. An App owns Flags and
spans Environments. A Flag decides which Variant an Entity receives; an Experiment Run measures
the effect using Exposures and Metric Events.

## Use the CLI first

Use the `splitch` CLI for control-plane work. It exposes stable JSON output, actionable errors, and
command-specific help. Never open or operate the Control Panel, hand the user Control Panel steps
to finish a task, or try to work around control-plane auth with browser automation or an API Key
(API Keys are data-plane only).

The user may need to approve a `splitch login` OAuth device flow, Personal Access Token step-up, or
an Approval Request an Environment Policy requires. Anything else you cannot complete through the
CLI is a Splitch defect: report the exact command, `splitch --version`, and error, and stop.

Check authentication and current scope first:

```bash
splitch context --json
```

`splitch context --json` reports either your interactive login session or `SPLITCH_TOKEN` Personal
Access Token metadata and authority, plus the resolved App and Environment. If the CLI is missing or
unauthenticated, install it with Node.js 24 or newer and log in (unset `SPLITCH_TOKEN` first if
present, because `splitch login` and `splitch logout` refuse to run while it is set):

```bash
npm install --global @splitch/cli
splitch login
```

## Scope every operation

Most commands act on an App, and many act on an Environment. Pass `--app` and `--env`, or select
the project scope once:

```bash
splitch use --app <app-id-or-slug> --env <environment-id-or-slug> --json
```

`splitch use` resolves selectors to canonical IDs and writes `splitch.json` (no credentials; safe
to commit). Precedence is command flags, then `SPLITCH_APP` / `SPLITCH_ENV`, then the nearest
`splitch.json` found while walking up parent directories. `splitch use` updates that nearest file
or creates one in the current directory. Never guess an unresolved or ambiguous scope.
`environment` is optional:

```json
{ "version": 1, "app": "app_...", "environment": "env_..." }
```

## Treat JSON as the agent contract

Pass `--json` on every command an agent consumes:

```bash
splitch flags list --json
splitch flags get <flag-key> --json | jq '.configurations'
```

With `--json`, stdout contains one JSON document and prose goes to stderr. Failures return a JSON
object containing `code`, `message`, `remediation`, `docsUrl`, and `details`. Branch on the exit
status and `code` instead of scraping human output or inferring success from an empty value.

List responses include `readTruncated`, `readLimit`, and `cursor`. When `readTruncated` is `true`,
do not treat the response as complete. Narrow the read or inspect that command's `--help` for
supported query and continuation flags (`--cursor`, `--limit`, etc.); not every list command is
paginable.

Use typed flags for common fields. For advanced request fields, inspect the command's generated
schema and pass the body as JSON:

```bash
splitch <resource> <action> --help
splitch <resource> <action> --body-json '<json>' --json
```

Do not invent commands, flags, request fields, or retry behavior; the installed binary's `--help`
is authoritative for its version.

The API can move ahead of an installed CLI. When the CLI refuses a flag or field that this skill or
the docs name, upgrade first (`npm install --global @splitch/cli@latest`), then retry. If the
newest CLI still refuses it, send the field through `--body-json`; if that is refused too, report a
CLI and API version mismatch and stop.

## Common operations

Inspect the resources relevant to your task before mutating:

```bash
splitch flags list --json
splitch flags get <flag-key> --json
splitch flag-config get <flag-key> --json
splitch experiments list --json
splitch experiment-results get <experiment-id> --json
```

Create, enable, and verify a boolean Flag (`--variants` is a boolean-Flag shortcut; use
`--body-json` for string, number, or JSON Flags):

```bash
splitch flags create --key <flag-key> --variants on,off \
  [--lifecycle-class <release|experiment|ops|permission>] [--owner <team>] [--expires-at <iso>] --json
splitch flag-config update <flag-key> --enabled true --rollout 100 --json
splitch flags verify <flag-key> --targeting-key <test-key> --json
```

Lifecycle inputs are optional. An unnamed class defaults to `release`, with owner defaulting to you
and expiry to 90 days out (30 for `experiment`). Pass `--lifecycle-class ops` for a kill switch or
`permission` for an entitlement gate; those classes are permanent and may omit owner and expiry.

`flags verify` makes a real data-plane round trip with the Environment's Client Key; `flags
test-eval` checks resolution through the authenticated control plane. Neither fires an Exposure.
Use them for checks instead of generating fake evaluation traffic.

For a simple string-equality Targeting Rule:

```bash
splitch flag-targeting-rules add <flag-key> --when <attribute>=<value> --serve <variant> --json
```

Use `flag-targeting-rules replace --body-json` for number or boolean Conditions, Segments,
non-equality operators, OR groups, reordering, or removal. Read the existing ordered rules first
because replacement sends the complete list and is last-write-wins.

Before creating or changing an Experiment, inspect the exact command help. The lifecycle is
`experiments create`, `experiments update`, `experiments start`, Results reads, then either
`runs conclude` (freezes decision evidence and requests winner Promotion) or `runs end` (stops the
Run without a Conclusion). A live Run freezes its assignment inputs and Targeting Rules: assignment
edits on the Experiment require `stageForNextRun` and affect only the next Run, and
`flag-targeting-rules` writes on that Flag fail with `RUN_FROZEN` until the Run ends.

## Test branch work in a Temporary Environment

To test Flag changes for one branch without editing a shared Environment such as `dev`, create a
Temporary Environment: an expiring copy of another Environment in the same App with its own
configuration and keys. Name its key after the work.

```bash
splitch envs create --key pr-123 --temporary --from dev --json   # returns the Client Key
splitch flag-config update <flag-key> --env pr-123 --enabled true --json
splitch envs sync --env pr-123 --from dev --json                 # reset from the source
splitch envs delete --env pr-123 --json                          # clean up when done
```

Mint an API Key for the Temporary Environment only if the server needs API Key diagnostics or
scoped event writes (see **Credentials** below).

- It expires 7 days after creation; `--expires-at 3d` or an ISO 8601 instant with an offset sets an
  earlier one. Expiry cannot be extended: create a new one from the same source instead.
- Sync replaces every Flag Configuration with the source's, including rollout salts, so a Targeting
  Key lands in the same bucket as in the source. Live Experiment Runs are never copied.
- Its Policy always allows every change, and it cannot host Experiments.
- After expiry, both keys and every mutation except `envs delete` fail with `ENVIRONMENT_EXPIRED`;
  once teardown finishes, the keys fail with `CREDENTIAL_REVOKED`. Point the application at a new
  Temporary Environment rather than falling back to `dev`.
- A `SPLITCH_TOKEN` granted `app:<app id>:owner:temporary_environments` can change only Temporary
  Environments. A `FORBIDDEN` refusal on `dev`, `prod`, or an App-level resource is that boundary
  working; report it rather than asking for a broader token unless the task needs a permanent
  change.

## Policies, errors, and retries

An Environment Policy may require confirmation or review. A gated mutation fails without partially
applying the change. Re-run with `--confirm` only when the response requests confirmation and the
caller authorized the mutation. `--confirm` cannot bypass a required Approval Request, and `DELETE`
commands do not accept `--confirm`.

Every error includes a `docsUrl`. Read that URL, or append `.md` for plain Markdown, and follow its
remediation.

For a retried logical mutation, reuse an explicit caller-owned `--idempotency-key`. Do not generate
a fresh key for each retry.

## Credentials

Construct an SDK client with **exactly one** credential (zero or both throws
`SDK_CREDENTIAL_CONFIGURATION_INVALID`):

- **Client Key (`pk_...`)** is public and safe for browsers, mobile apps, and servers. It unlocks
  `evaluate`, `evaluateDetails`, `verify`, `evaluateAll`, `track`, and `activate`. Read it with
  `splitch client-key get --json` (use `keyMaterial`, not `keyId`).
- **API Key (`sk_...`)** is secret, server-side only, and **cannot call `evaluate` or
  `evaluateDetails`**. Grant `data-plane:evaluate` for `peekVariant`, `verify`, and `evaluateAll`.
  Grant `data-plane:write` for `track` and `activate`. Its value is shown once at creation. Never
  print it, paste it into chat, commit it, or put it in client code.

Write a new API Key directly to a non-existent mode-`0600` file so the secret never enters terminal
output:

```bash
splitch api-keys create --body-json '{"scopes":["data-plane:evaluate"]}' \
  --output-file <secret-file> --json
```

## Consumer code

When implementing Splitch in an application, inspect the live Flag and Environment with the CLI
before editing code. Reuse the application's existing Splitch client and follow the matching
official SDK guide. Preserve these data contracts:

- `evaluate` and `evaluateDetails` fire an Exposure. Call them only where the Entity encounters the
  Variant.
- Admin previews, health checks, and CI use `flags verify`, `verify`, or `peekVariant` instead of
  `evaluate`.
- Use the application's stable Targeting Key. The SDK auto-generates `idempotencyKey` on normal
  calls (and forbids `retries > 0`); pass an explicit `idempotencyKey` only when the application
  manages its own retries, reusing one key across attempts of the same logical Evaluation.
- Metric Events are measured facts. Call `track` at the real domain-event boundary with the same
  Entity identity and a caller-owned `eventId` reused on retry; never manufacture events or
  Exposures to populate Results.
- Keep `reason: ERROR` observable. Never silently treat a fallback value as a successful resolution.

## Documentation

Prefer the machine-readable Markdown endpoints rather than browsing HTML:

- Documentation index: <https://splitch.dev/llms.txt>
- CLI guide and command reference: <https://splitch.dev/docs/cli.md>
- Quickstart: <https://splitch.dev/quickstart.md>
- Code-agent integration guide: <https://splitch.dev/docs/code-agents.md>
- SDK methods and Exposure behavior: <https://splitch.dev/docs/sdk/methods.md>
- Credentials: <https://splitch.dev/docs/sdk/credentials.md>
- Error catalog: <https://splitch.dev/docs/errors.md>

## Finish with evidence

Control-plane mutations with `--json` return the updated resource directly. After a Flag change,
run `splitch flags verify <flag-key> --targeting-key <test-key> --json` against the intended App
and Environment to confirm live data-plane resolution (which the control-plane write response does
not test). Report the resolved scope, changed resource IDs, and verification result without
exposing credential material.
