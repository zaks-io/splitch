/** Applies SQL to the shared-preview D1 database through wrangler. */

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const DEFAULT_TIMEOUT_MS = 60_000;

/** Runs a script of any size. D1 serves no other query while it imports the file. */
export function executeSharedPreviewSql(sql, options) {
  const tempDir = mkdtempSync(join(tmpdir(), "splitch-smoke-seed-"));
  const sqlPath = join(tempDir, "seed.sql");
  try {
    writeFileSync(sqlPath, sql);
    return execute(["--file", sqlPath], options);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/** Runs a few statements as an ordinary query, so a journey in progress keeps its database. */
export function querySharedPreviewSql(sql, options) {
  return execute(["--command", sql], options);
}

function execute(source, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const repoRoot = resolve(import.meta.dirname, "..", "..");
  const result = spawnSync(
    "pnpm",
    [
      "exec",
      "wrangler",
      "d1",
      "execute",
      "DB",
      "--remote",
      "--env",
      "shared-preview",
      "--config",
      join(repoRoot, "packages", "db", "wrangler.jsonc"),
      ...source,
    ],
    { cwd: repoRoot, stdio: "inherit", timeout: timeoutMs },
  );

  if (result.error && result.error.code !== "ETIMEDOUT") {
    throw result.error;
  }
  if (result.error?.code === "ETIMEDOUT" || result.signal === "SIGTERM") {
    throw new Error(`shared-preview D1: wrangler d1 execute timed out after ${timeoutMs}ms`);
  }
  return result.status ?? 1;
}
