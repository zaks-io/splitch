# The architecture model is LikeC4, checked against deploy config in CI

**Status:** accepted

The architecture lived in hand-drawn Mermaid diagrams and prose tables across `docs/architecture/`
and `docs/spec/`. They drifted: `storage-map.md` assigns ops telemetry to Analytics Engine, which
no Worker binds, and `system-architecture.md` lists the paused ID-JAG door as live. Nothing failed
when a Worker gained a binding, a Durable Object, a queue, or an RPC method that no diagram showed.

The architecture is now one LikeC4 model in `packages/architecture`: people and systems, the eight
Worker containers, components, Durable Objects, every store (D1 tables, KV namespaces, queues, R2,
Tinybird), data flows, and user journeys, with C4 views over it. Two rules keep it true:

- **Generated where code is the truth.** Store schemas (D1 tables first) are generated from the
  source that defines them. A test fails when a generated file is stale.
- **Checked where code is not enough.** A conformance test reads each Worker's effective production
  wrangler config and its exported `WorkerEntrypoint` classes, then fails CI when a binding, Durable
  Object, queue producer or consumer, cron, custom domain, entrypoint, or RPC method is missing from
  the model, points at the wrong element, or is modeled but no longer deployed. KV namespaces are
  the one exception to "wrong element": the model names them by binding, so the test only checks
  that every Worker binding one name uses the same namespace id, not which id that is.

Hand-written semantics (what a component does, how a flow moves, what a journey means) stay in the
DSL, reviewed like code. The diagrams are browsed with `pnpm --filter @splitch/architecture dev`, and
CI uploads the built site as the `architecture-site` artifact.

## Considered options

- **Keep Mermaid in Markdown** — rejected. No shared model, so the same Worker is redrawn per page,
  and nothing can be checked against config.
- **Structurizr DSL** — rejected. Same C4 model, but its tooling is a Java server or a hosted
  service, and it has no TypeScript API for the conformance test.
- **LikeC4** — accepted. C4 model as code with dynamic views for flows, a TypeScript API the tests
  read, a static site build, and a pinned npm package that fits the workspace.

## Consequences

- Adding a binding, Durable Object, queue, cron, route, or entrypoint method to a Worker fails
  `@splitch/architecture#test` until the model draws it. The failure names the element to add.
- The `dev` script strips AI provider keys from the LikeC4 server's environment, because LikeC4
  otherwise installs an AI SDK and spends tokens when it finds one.
- Relative links in the model are checked. `--affected` selects the package only when a workspace
  package changes, so CI also runs the architecture test after the affected verify. Its inputs
  include `docs/**`, so a docs-only rename that breaks a model link fails the pull request.
