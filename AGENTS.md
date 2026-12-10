# Agents

`splitch` is a pnpm + Turborepo monorepo for unified feature flags and A/B experimentation on
Cloudflare Workers, D1/KV/Durable Objects, and Tinybird (`apps/*` deployable Workers, CLI, and
frontends; `packages/*` internal and public libraries; `infra/tinybird` analytics).

## Where to read (load only what the task touches)

| Doc                                                                | Read when                                                                                                                                                                    |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`docs/vision.md`](docs/vision.md)                                 | Resolving ambiguous product or design decisions (agent-first parity, scale, statistical rigor, fail-loud, privacy).                                                          |
| [`CONTEXT.md`](CONTEXT.md)                                         | Naming or changing domain concepts or APIs. Load only the matching workspace `CONTEXT.md` next. Use Flagship/OpenFeature and splitch terms verbatim; do not invent synonyms. |
| [`docs/spec/README.md`](docs/spec/README.md)                       | Building or changing contracts, storage, or runtime behavior (`docs/spec/` is source of truth; `docs/adr/` records why).                                                     |
| [`docs/agents/workflow/config.md`](docs/agents/workflow/config.md) | Using any `ziw-*` workflow skill under `.agents/skills/`, Linear, PR gates, or deploys.                                                                                      |

## Repo gotchas

- **Worktree setup:** In a fresh Git worktree missing `node_modules` or Lefthook hooks, run
  `pnpm worktree:setup` before running commands or committing. It installs dependencies and hooks
  and copies `.env.local` from the main checkout when available (a failed env copy warns without
  blocking).
- **Local gates vs CI:** `pnpm verify:push` (pre-push hook) is a lean static + D1 + Tinybird check;
  it skips `test`, `build`, `depcruise`, `spec:lint`, `docs:lint`, `check:cli-mcp-parity`, and
  `smoke:local:api`. Run `pnpm format:write` to format both code (Biome) and Markdown (Prettier),
  run `pnpm test` (or targeted package tests) locally, and run `pnpm smoke:local:api` when touching
  API Workers, SDK, runtime, or contracts. Never bypass hooks with `--no-verify`.
- **Shared-sandbox concurrency:** Root scripts cap Turbo (`concurrency: 2`) and Vitest
  (`VITEST_MAX_WORKERS=2`). Pass `--maxWorkers=2` on direct workspace Vitest commands, and never
  pass Turbo's deprecated `--parallel` flag.
- **File-size ratchet:** Pre-commit (`scripts/check-file-size.mjs`) rejects staged
  `.ts/.tsx/.js/.mjs/.cjs/.css` files that cross 300 code lines or 600 total lines (or grow further
  if already over). Split new modules early rather than at commit time.
- **Security and tenant isolation:** Never log API Keys, tokens, passwords, or raw credentials, and
  never return a secret `API Key` after creation (distinct from public `Client Key`). Never import
  `drizzle-orm/d1` outside `packages/db/src/repo/client.ts` — D1 has no row-level security, so every
  query must go through scope-bound `createRepository` in `@splitch/db`.
- **CLI/MCP parity and public surfaces:** Control-plane changes stay in parity across
  `@splitch/contracts`, `@splitch/control-plane-sdk`, `@splitch/cli`, and `@splitch/mcp-server`
  (`pnpm check:cli-mcp-parity`). Published CLI help, MCP descriptions, and `skills/splitch/SKILL.md`
  (the end-user skill for using splitch, not repo dev rules) must not reference repo-internal paths,
  ADRs, or ticket IDs.
- **Generated / vendored files:** Do not hand-edit `.agents/skills/*` (generated from
  `zaks-io/skills`), `*.gen.ts`, `worker-configuration.d.ts`, or
  `apps/mcp-server/src/mcp-resource-files.generated.ts`.
