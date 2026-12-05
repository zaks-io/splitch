import { existsSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

export const architectureDir = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = resolve(architectureDir, "../..");

/**
 * The Worker apps this model is checked against. Each is a workspace devDependency so that
 * `turbo --affected` reruns this package when one of them changes.
 */
export const workerApps = {
  "analysis-api": dirname(require.resolve("@splitch/analysis-api/package.json")),
  "auth-api": dirname(require.resolve("@splitch/auth-api/package.json")),
  "control-panel": dirname(require.resolve("@splitch/control-panel/package.json")),
  "control-plane-api": dirname(require.resolve("@splitch/control-plane-api/package.json")),
  "evaluation-api": dirname(require.resolve("@splitch/evaluation-api/package.json")),
  "event-ingest-api": dirname(require.resolve("@splitch/event-ingest-api/package.json")),
  marketing: dirname(require.resolve("@splitch/marketing/package.json")),
  "mcp-server": dirname(require.resolve("@splitch/mcp-server/package.json")),
} as const satisfies Record<string, string>;

export type WorkerName = keyof typeof workerApps;

export const workerNames = Object.keys(workerApps) as WorkerName[];

/** Apps that carry a Wrangler config deploy as Workers, so `workerApps` must list every one. */
export function appsWithWranglerConfig(): string[] {
  const apps = join(repoRoot, "apps");
  const configs = ["wrangler.jsonc", "wrangler.json", "wrangler.toml"];
  return readdirSync(apps)
    .filter((name) => configs.some((config) => existsSync(join(apps, name, config))))
    .sort();
}

/** Repo-relative path with forward slashes, for metadata and messages. */
export function repoPath(absolute: string): string {
  return absolute
    .slice(repoRoot.length + 1)
    .split("\\")
    .join("/");
}
