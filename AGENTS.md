# Agents

`splitch` is a pnpm + Turborepo monorepo for unified feature flags and A/B experimentation on
Cloudflare Workers, D1/KV/Durable Objects, and Tinybird (`apps/*`, `packages/*`, `infra/tinybird`).

## Where to read (load only what the task touches)

| Doc                                                                | Read when                                                                                                         |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| [`docs/vision.md`](docs/vision.md)                                 | Resolving ambiguous product or design decisions.                                                                  |
| [`CONTEXT.md`](CONTEXT.md)                                         | Naming or changing domain concepts/APIs (then load only the matching workspace `CONTEXT.md`; use terms verbatim). |
| [`docs/spec/README.md`](docs/spec/README.md)                       | Building or changing contracts, storage, or runtime behavior (`docs/adr/` records why).                           |
| [`docs/agents/workflow/config.md`](docs/agents/workflow/config.md) | Using any `ziw-*` skill under `.agents/skills/`, Linear, PR gates, or deploys.                                    |

## Repo gotchas

- **Worktrees:** If `node_modules` or Lefthook hooks are missing, run `pnpm worktree:setup` first.
- **Verification:** `pnpm verify:push` is a lean static + D1 + Tinybird check — it skips `test`,
  `build`, and `smoke:local:api`, so run relevant tests/smoke explicitly. `pnpm format:write` runs
  both Biome (code) and Prettier (Markdown). Never use `--no-verify`.
- **Concurrency:** Pass `--maxWorkers=2` on direct workspace Vitest calls and never use Turbo's
  deprecated `--parallel` flag (shared sandbox cap).
- **File size:** Pre-commit (`scripts/check-file-size.mjs`) rejects staged source/CSS files over
  300 code lines or 600 total lines (or growing further if already over); split modules early.
- **Security:** Never log secrets, API Keys, or tokens, never return a secret `API Key` after
  creation, and keep all D1 queries behind `createRepository` in `@splitch/db` (no `drizzle-orm/d1`
  outside `packages/db/src/repo/client.ts`).
