# The architecture model is LikeC4, checked against deploy config in CI

**Status:** accepted

The architecture lived in hand-drawn Mermaid diagrams and prose tables across `docs/architecture/`
and `docs/spec/`. They drifted: `storage-map.md` assigns ops telemetry to Analytics Engine, which
no Worker binds, and `system-architecture.md` lists the paused ID-JAG door as live. Nothing failed
when a Worker gained a binding, a Durable Object, a queue, or an RPC method that no diagram showed.

The architecture is now one LikeC4 model in `packages/architecture`: people and systems, the eight
Worker containers, components, Durable Objects, every store (D1 tables, KV namespaces, queues, R2,
Tinybird), data flows, and user journeys, with C4 views over it. The model follows three rules.

- **Generated where code is the truth.** Store schemas (D1 tables first) are generated from the
  source that defines them. The route registry, production Wrangler bindings, and delegated
  handler allowlists supply the public and binding route modules. The Control Panel operation
  table supplies the signed binding's routes and views. The exported entrypoint classes supply
  the RPC method children. Wrangler targets supply the deployment instances, runtime dependencies
  supply the package graph, and the CLI, MCP, and route registries supply client area lists. A
  test fails when a generated file is stale.
- **Checked where code is not enough.** A conformance test reads each Worker's effective production
  wrangler config and its exported `WorkerEntrypoint` classes, then fails CI when a binding, Durable
  Object, queue producer or consumer, cron, custom domain, entrypoint, or RPC method is missing from
  the model, points at the wrong element, or is modeled but no longer deployed. KV namespaces are
  the one exception to "wrong element": the model names them by binding, so the test only checks
  that every Worker binding one name uses the same namespace id, not which id that is.
- **Checked against source where the code decides.** A source check reads each Worker's TypeScript
  program. It derives which element reads or writes each store and calls each Durable Object and
  service binding. It follows `Repository` values into narrowed interfaces and expands D1 trigger
  chains by statement event and known SET columns. Unknown SET columns can match any `UPDATE OF`
  trigger, and a trigger's `WHEN` predicate may let it run. The check fails CI when the model's relationships and the code disagree in either
  direction. Calls to named RPC methods match their generated children. A service binding's
  `fetch` can match relationships to its entrypoint's route modules. Relationships generally
  stay hand-written because their titles carry the meaning. The Panel and MCP modules that
  share the Control Plane router inherit the matching public module relationships. D1 reads
  may stay unmodeled because most components read several tables just to scope a request.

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

- Every entrypoint with relationships opens to what it serves. Relationships, flows, and
  journeys name a route module or RPC method child when the entrypoint has children. Each child
  leads to a component in the same Worker. The Control Panel, Marketing, and MCP server public
  entrypoints open scoped views of their dispatch components.
- Adding a binding, Durable Object, queue, cron, route, or entrypoint method to a Worker fails
  `@splitch/architecture#test` until the model draws it. The failure names the missing element
  or relationship.
- Changing which component touches a store or binding fails the same test until the relationship
  moves with it. The failure names the edge and the source line. The model's source links double as
  ownership: a file, directory, or `file.ts#callable` link decides which element the code belongs
  to. The source check adds about 40 seconds to the package's tests.
- The `dev` script strips AI provider keys from the LikeC4 server's environment, because LikeC4
  otherwise installs an AI SDK and spends tokens when it finds one.
- Relative links in the model are checked. `--affected` selects the package only when a workspace
  package changes, so CI also runs the architecture test after the affected verify. Its inputs
  include `docs/**`, so a docs-only rename that breaks a model link fails the pull request.
