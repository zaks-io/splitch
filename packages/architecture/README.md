# @splitch/architecture

The splitch architecture as a [LikeC4](https://likec4.dev) model: who uses splitch, the Workers and
their components, every store and its schema, how data flows between them, and the user journeys
on top. Tests keep it true to the deploy config and the code
([ADR-0066](../../docs/adr/0066-the-architecture-model-is-likec4-checked-against-deploy-config.md)).
Terms follow [CONTEXT.md](../../CONTEXT.md).

## View it

```sh
pnpm --filter @splitch/architecture dev   # live preview with hot reload
pnpm --filter @splitch/architecture build # static site in dist/, served from any path
```

The production deploy publishes `main` to <https://specs.splitch.dev> as a static-assets Worker
(`wrangler.jsonc`). It redeploys when this package or the shared toolchain changes, not when a
Worker app it checks does. When a pull request changes the model or a Worker it is checked
against, CI builds the site and uploads it as the `architecture-site` artifact. Unzip it and serve
the folder with any static server; browsers will not run it from `file://`. Specification and
ADR links open the document on GitHub's `main` branch. Relative implementation links open in the
checkout with the LikeC4 VS Code extension.

The site wears the splitch brand. Diagram colors are `color` declarations in
`model/specification.c4`, refined with text and relationship values in `likec4.config.json`.
`likec4.app.config.ts` points LikeC4 at `src/site/`, which supplies the logo, fonts, and chrome
tokens; `src/site/brand-html.ts` then swaps LikeC4's favicon and page title in the built HTML.
Edge labels draw their configured colors as-is rather than LikeC4's translucent blend, and
`src/site/palette.test.ts` holds every diagram color's text at WCAG AA (4.5:1).

## Trace a request

Start in **System context**. Open **Management clients** for the Control Panel, CLI, and MCP, or
**Customer runtimes and SDKs** for hosted and local evaluation. **Application Workers** shows the
Worker boundaries. **Stores by Worker** links to the D1, KV, Tinybird, Convex, and SQLite schemas.
**Cloudflare limits** highlights current throughput bottlenecks across Workers, Durable Objects,
D1, Queues, KV, customer Cloudflare Workers, and Tinybird. **Security and threat model** maps trust
boundaries, credential tiers, signed inter-Worker delegations, outbound integration SSRF controls,
App isolation, privacy reset orchestration, and tracked hardening gaps against
[docs/spec/platform/security-model.md](../../docs/spec/platform/security-model.md).
Open a Worker's entrypoint under **Components** to see what it serves. API and binding views
show route modules and RPC methods with their callers and handlers. The Control Panel, Marketing,
and MCP server public entrypoints open the views of their request dispatch.

For a missing Experiment result, open **Journeys / Experimenter / Watch Run results and SRM**.
Follow the results request to **Experiment results and SRM alarms**, then the Analysis request to
**Analysis reads from Tinybird**. Open a pipe's details for its query source. For a missing
denominator, **First-touch Exposure deduplication** shows the relationship between the raw log and first-touch rows.
Each diagram's details contain its linked specs or decisions where applicable.

Specs describe the intended contract. For example, Web Analytics capture and backup export have
design documents. Their links are labeled as planned. The deployment views describe the Wrangler
targets of the Worker apps; this site's own Worker documents the system rather than being part of it,
so the model leaves it out.

The Deployment views show each Wrangler target, its Cloudflare runtime and stores, and the customer
and external services it connects to. Worker instances inherit their logical bindings.

The `dev` script removes AI provider keys from the LikeC4 server's environment. With a key present,
LikeC4 installs an AI SDK into this package and enables a chat that spends tokens. If a layout looks
stale after an edit, restart the server.

## Test health by node

`model/tests.gen.c4` attaches each component, Worker, shared package, and Tinybird pipe's mapped
`unitTests`, `integrationTests`, and `pipeTests` in element metadata, derived statically from test
imports and model source links.

Live pass/fail/stale results stay ephemeral under `.architecture/` (gitignored) and hash each test
file together with its direct imports and owned production files so any unverified edit flips a
node to `stale` rather than reporting a cached pass:

```sh
pnpm arch status                                       # summary across all testable nodes
pnpm arch status splitch.evaluation-api.evaluate --json
pnpm arch verify splitch.evaluation-api.evaluate --json
pnpm arch verify splitch.evaluation-api.evaluate --with-dependents
pnpm arch record path/to/vitest-report.json            # ingest Vitest JSON output from this checkout
pnpm arch mcp-overlay                                  # write gitignored model/test-status.local.c4 for `likec4 mcp`
pnpm arch mcp-overlay --clear                          # remove the local MCP overlay
```

Recording keeps the newest run for each file and checks its inputs against the run start time.
Rerun the tests if a watched file changed before import. A suite that ran no assertions stays stale.

When `.architecture/test-status.json` is present during `dev` or `build`, the custom `LikeC4Diagram`
wrapper in `src/site/test-status-overlay.tsx` renders passing, failing, stale, and untested pills on
diagram nodes.

## Layout

Every `*.gen.c4` file is generated; never edit one by hand. The rest are hand-written.

| Path                                       | Holds                                                                                    |
| ------------------------------------------ | ---------------------------------------------------------------------------------------- |
| `model/specification.c4`                   | Element, deployment node, and relationship kinds, plus tags.                             |
| `model/landscape.c4`                       | People, customer-owned software, and external services.                                  |
| `model/splitch.c4`                         | The `splitch` system and its containers: Workers, the CLI, and stores.                   |
| `model/clients.c4`                         | How people, the CLI, and customer software reach splitch.                                |
| `model/client-areas.gen.c4`                | Each client area's commands, tools, or routes, from the registries and the area's rule.  |
| `model/packages.c4`                        | Shared workspace libraries. `packages.gen.c4` adds each app's runtime dependencies.      |
| `model/tests.gen.c4`                       | Mapped `unitTests`, `integrationTests`, and `pipeTests` per node from test imports.      |
| `model/workers/<worker>.c4`                | One Worker's entrypoints, components, Durable Objects, and bindings.                     |
| `model/workers/<worker>/`                  | A large Worker's further files, such as `routes.c4` for its route modules.               |
| `model/workers/<worker>/binding-access.c4` | Further relationships from the Worker's components to stores and other bindings.         |
| `model/data/`                              | Store contents, generated API route modules, and generated RPC method children.          |
| `model/views/data/`                        | Schema and entrypoint views, including generated views for the API and service bindings. |
| `model/deployment/<target>.c4`             | A Wrangler target's labels, links, customer and managed services, and relationships.     |
| `model/deployment/<target>.gen.c4`         | The target's Worker, store, and queue instances from its effective Wrangler config.      |
| `model/views/flows/`                       | Data flows: how a request or a row moves through Workers and stores.                     |
| `model/views/journeys/`                    | User journeys by persona, from the person to the first splitch door.                     |
| `model/views/deployment.c4`                | Local, shared preview, and production deployment diagrams.                               |
| `model/views/cloudflare-limits.c4`         | Cloudflare and external throughput bottlenecks, rate limits, and queue consumer caps.    |
| `model/views/security-threat-model.c4`     | Trust boundaries, credential tiers, delegations, isolation, privacy, and hardening gaps. |
| `model/views/`                             | Views only, foldered by number in reading order.                                         |
| `src/generators/`                          | Generators for `*.gen.c4` files.                                                         |
| `src/access/`                              | Worker source programs, source ownership, binding resolution, and the access checks.     |
| `src/site/`                                | The site's brand: logo, fonts, chrome tokens, and the HTML post-build.                   |
| `public/`                                  | Brand icons from `pnpm brand:assets` and the security `_headers`.                        |
| `src/conformance/`                         | The check against wrangler config and Worker entrypoints.                                |

A new Wrangler target needs a hand-written `model/deployment/<target>.c4` declaring the target node,
its Cloudflare account, and the group labels before `generate` can fill it.

`model/workers/evaluation-api.c4` is the worked example: copy its shape for a new Worker.

## Conventions

- Model and views live in separate files. Elements are added to a container from another file with
  `extend`, which needs full names such as `splitch.kv.config-store`.
- A binding is drawn once, with its name in metadata: `metadata { binding "CONFIG_STORE" }`. A
  Worker's own Durable Objects, rate limiters, and static assets are elements that carry the
  binding. Everything else it binds (KV, D1, R2, queues, another Worker's Durable Object or
  entrypoint) is a relationship from the component that uses it.
- Durable Objects carry `class`. Entrypoints carry `entrypoint` (`default` for the fetch handler)
  and generated RPC children carry `method`. Containers carry `script`, `hostname`, and `cron`.
  Queues carry their production `queue` name.
- Link a spec or ADR on its owning element, relationship, or deployment node with its GitHub `blob/main` URL.
  The static viewer opens the document directly. CI checks the path against this checkout.
  Relative source links resolve from the model file that declares them.
- View folders come from the title (`"2 Containers / Workers"`) or a `views "5 Flows / Data plane"`
  block. LikeC4 sorts folders alphabetically, so the number sets the reading order; `order` sets it
  inside a folder.
- A flow shows what happens inside splitch; a journey shows what a person or agent does and stops at
  the first splitch door. Use `alt`, `opt`, `loop`, and `try` only where the code branches, polls,
  or retries, and `notes` for a sentence of context on a step.
- Every entrypoint with relationships opens to what it serves. Callers, relationships, flows, and
  journeys name its route module or RPC method child when it has children. Each child connects to
  a component in the same Worker that handles it.
- The route registry supplies the Control Plane and Evaluation public route modules. Production
  Wrangler bindings place delegated routes on their owning entrypoint, and the Worker's allowlist
  identifies the binding-only routes it admits. The Control Panel operation table supplies the
  signed binding's route modules and its Panel views. The MCP binding uses the Control Plane
  router's binding routes. The generator copies applicable Control Plane public module
  relationships to the Panel and MCP modules that share their handlers.
- Auth API route modules list their Hono endpoints by hand. Hand-written children also cover
  health and internal sinks outside the registry. The Control Panel, Marketing, and MCP server
  public entrypoints have scoped views of their existing components. The unbound Analysis public
  entrypoint stays a leaf.
- The exported `WorkerEntrypoint` classes supply the RPC method children. Link each child to its
  handler by hand. The access check matches RPC calls to those methods and matches a service
  binding's `fetch` to route modules of its entrypoint.
- Every element with children has a scoped view (`view x of element`), which LikeC4 opens when the
  element is clicked. Use `include *` in it to show the children with their callers and dependencies.
  When the relationships attach to the element itself, as for a KV namespace or Durable Object, also
  `include splitch.** -> element, element -> splitch.**` so its callers appear. A broad element may
  split its children across several scoped views; together they must show every child.
- A source link also tells the access check which element owns the code. A file link owns the file,
  a directory link owns every file under it, and `file.ts#callable` owns one function; the most
  specific link wins. Use callable links for shared package code that a component owns. Code no
  link owns is credited to the owned code that calls it.
- A client area carries a short membership rule, and `generate` fills in its list. CLI and MCP areas
  name their contract `routeModules`; an entry with no operation, or one placed outside its
  module's area, goes in `explicitCommands` or `explicitTools`. Control Panel and Marketing areas
  use `explicitRouteIds` and `routeIdPrefixes`, and the longest prefix wins. An entry that matches
  no area or several fails generation.
- Markdown blocks use `"""`. `likec4 format` writes them that way, and `lint` checks it.

## Checks

`pnpm --filter @splitch/architecture test` fails when:

- a Worker's production binding, Durable Object, queue producer or consumer, dead-letter queue, cron,
  custom domain, entrypoint, or RPC method is missing from the model or lands on the wrong element;
- a production rate-limit binding's `limit` or `period` drifts from its `rateLimiter` metadata or
  `cloudflare-limits` overview summary, a queue consumer label in the limits views disagrees with
  production Wrangler settings, a limits view is unreachable from System context, or a `#bottleneck`
  element appears in no limits view;
- a view under `9 Security and threat model` is unreachable from System context, has unlabeled or
  collapsed edges, omits its `security-model.md` link, leaves out a deployed Worker or
  `#trust-boundary` element, disagrees with `security-model.md` or `system-architecture.md` view
  references, or drifts from production Wrangler isolation invariants (`workers_dev: false`,
  `redact_query_string: true`, binding-only `analysis-api`, zero-store `marketing`, and least-privilege
  `mcp-server`);
- the model names a binding, queue, KV namespace, or Worker that production no longer has;
- a Wrangler target has no instance of its Worker in the corresponding deployment environment,
  or a modeled Worker instance has no matching Wrangler target;
- a Worker, queue, dead-letter queue, Durable Object, KV namespace, R2 bucket, D1 schema module,
  cron, API route module, RPC method, or Worker-accessed Tinybird datasource or pipe appears in no
  data flow, or a forward flow step has no matching model relationship;
- a Control Panel route, CLI command, CLI command group, MCP tool area, or Marketing area appears in
  no journey, or a person or the coding agent starts none;
- Worker code writes a D1 table, reads or writes a KV namespace or R2 bucket, enqueues to a queue, or
  calls a Durable Object or service binding, and the model draws no matching relationship from the
  element that owns the code. A `writes` relationship also covers reads. D1 reads may stay unmodeled,
  because most components read several tables just to scope a request;
- a modeled store or binding relationship from inside a Worker has no code behind it, including a
  D1 `reads` relationship. D1 writes include those that the deployed triggers in
  `packages/db/migrations` imply. The check follows each matching statement event through the
  trigger chain. An `UPDATE OF` trigger matches when a SET column overlaps, or when the SET columns
  cannot be determined statically. A `WHEN` predicate may allow the trigger to run;
- a call on a Repository facet matches its declared interface but the check cannot trace it to a
  Repository value through aliases, parameters, fields, or wrapper returns;
- an access can't be resolved to exactly one binding, or its code reaches no owning element;
- a D1 table has no writer;
- an entrypoint with relationships has neither children nor its own scoped view, a relationship,
  flow step, or journey step names an entrypoint that has children, or a child has no handler
  relationship to a component of its own Worker;
- an element with children has no scoped view, its scoped views together leave a child out, or
  they draw none of the element's own relationships;
- the Auth API's Hono app mounts a route that no route module lists, or a route module lists one
  it no longer mounts;
- a generated file is stale (run `pnpm --filter @splitch/architecture generate` and commit), a
  binding or runtime dependency has no modeled element, or a registry entry matches no client area
  or several. Generation also fails if a delegated route has no unique binding entrypoint, the
  placement disagrees with its handler's allowlist, or a Panel operation matches several routes;
- a spec or ADR has no element, relationship, or deployment link (a view link alone does not count), or a repository link points at a missing file;
- a hand-written file uses reserved language from CONTEXT.md.

`lint` runs `likec4 validate`, which also rejects unknown `[[element]]` links in descriptions, and
`likec4 format --check`.
