#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  verifyAssignmentSnapshotProof,
  verifyDeployedAssignmentSnapshot,
} from "./lib/assignment-legacy-readiness.mjs";
import {
  createResetPlan,
  SHARED_PREVIEW_TARGET as TARGET,
} from "./lib/shared-preview-reset-plan.mjs";

const TINYBIRD_BRANCH = "shared_preview";
const COPY_PIPE = "cp_deduped_exposures";
const SYSTEM_D1_TABLE_PREFIXES = ["_cf_", "d1_", "sqlite_"];
const RESET_VERSION_TABLE = "shared_preview_snapshot_version";
const SNAPSHOT_DELETIONS = "environment_snapshot_deletions";
const SNAPSHOT_COUNTERS = new Set([
  "environment_snapshot_totals",
  "environment_snapshot_flag_sizes",
]);
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function runReset(
  plan,
  { command = runCommand, now = () => new Date().toISOString(), wait = waitForMinuteSweep } = {},
) {
  requireEnvironment(["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "TB_TOKEN", "TB_HOST"]);
  const snapshotState = process.env.ASSIGNMENT_LEGACY_STATE;
  const proofKey = plan.assignmentKvId
    ? verifyAssignmentSnapshotProof(plan.assignmentKvId, snapshotState, command)
    : undefined;
  if (proofKey) {
    verifyDeployedAssignmentSnapshot(
      plan.assignmentWorkerName,
      plan.assignmentKvId,
      snapshotState,
      command,
    );
  }
  if (tinybirdBranchExists(command)) {
    command("tb", ["--no-version-warning", "branch", "rm", TINYBIRD_BRANCH, "--yes"]);
  }
  command("tb", [
    "--no-version-warning",
    "branch",
    "create",
    TINYBIRD_BRANCH,
    "--last-partition",
    "--wait",
  ]);
  command("tb", ["--no-version-warning", `--branch=${TINYBIRD_BRANCH}`, "build"]);
  command(
    "pnpm",
    [
      "exec",
      "wrangler",
      "d1",
      "migrations",
      "apply",
      "DB",
      "--remote",
      "--env",
      TARGET,
      "--config",
      plan.dbConfigPath,
    ],
    { cwd: plan.dbDir },
  );

  const tables = listResettableD1Tables(plan, command);
  const hasSnapshotCleanup = tables.includes(SNAPSHOT_DELETIONS);
  const configVersion = hasSnapshotCleanup ? nextSnapshotVersion(plan, command, now()) : 0;
  const clearedTables = tables.filter(
    (table) => table !== SNAPSHOT_DELETIONS && table !== RESET_VERSION_TABLE,
  );
  if (tables.length > 0) {
    command(
      "pnpm",
      [
        "exec",
        "wrangler",
        "d1",
        "execute",
        "DB",
        "--remote",
        "--env",
        TARGET,
        "--config",
        plan.dbConfigPath,
        "--command",
        resetSql(clearedTables.filter((table) => !SNAPSHOT_COUNTERS.has(table))),
      ],
      { cwd: plan.dbDir },
    );
    assertEmptyD1Tables(plan, clearedTables, command);
  }
  if (hasSnapshotCleanup) drainSnapshotCleanup(plan, command, wait);

  for (const namespaceId of plan.kvIds) {
    const preserved = namespaceId === plan.assignmentKvId ? proofKey : undefined;
    for (const key of listKvKeys(namespaceId, command)) {
      if (key === preserved) continue;
      command("pnpm", [
        "exec",
        "wrangler",
        "kv",
        "key",
        "delete",
        key,
        "--remote",
        "--namespace-id",
        namespaceId,
      ]);
    }
    if (listKvKeys(namespaceId, command).some((key) => key !== preserved)) {
      throw new Error(
        `shared-preview KV ${namespaceId} still contains resettable keys after reset`,
      );
    }
  }
  if (plan.assignmentKvId)
    verifyAssignmentSnapshotProof(plan.assignmentKvId, snapshotState, command);

  command("pnpm", ["shared-preview:seed-smoke", `--config-version=${configVersion}`]);
  command("tb", [
    "--no-version-warning",
    `--branch=${TINYBIRD_BRANCH}`,
    "copy",
    "run",
    COPY_PIPE,
    "--wait",
    "--param",
    `copy_watermark_ts=${now()}`,
  ]);
}

function tinybirdBranchExists(command) {
  const result = command("tb", ["--no-version-warning", "branch", "ls"], { capture: true });
  return new RegExp(`(^|\\s)${TINYBIRD_BRANCH}(\\s|$)`, "m").test(result.stdout);
}

function listResettableD1Tables(plan, command) {
  const result = command(
    "pnpm",
    [
      "exec",
      "wrangler",
      "d1",
      "execute",
      "DB",
      "--remote",
      "--env",
      TARGET,
      "--config",
      plan.dbConfigPath,
      "--json",
      "--command",
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    ],
    { cwd: plan.dbDir, capture: true },
  );
  return readD1Rows(result.stdout)
    .map((row) => row.name)
    .filter((name) => typeof name === "string")
    .filter((name) => !SYSTEM_D1_TABLE_PREFIXES.some((prefix) => name.startsWith(prefix)))
    .map((name) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        throw new Error(`shared-preview D1 returned an unsafe table name: ${name}`);
      }
      return name;
    });
}

function readD1Rows(output) {
  let parsed;
  try {
    parsed = JSON.parse(output);
  } catch {
    throw new Error("shared-preview D1 table listing returned invalid JSON");
  }
  const rows = Array.isArray(parsed)
    ? parsed.flatMap((entry) => entry?.results ?? [])
    : (parsed?.results ?? []);
  if (!Array.isArray(rows))
    throw new Error("shared-preview D1 table listing returned no result rows");
  return rows;
}

function resetSql(tables) {
  return [
    "BEGIN",
    "PRAGMA defer_foreign_keys = ON",
    ...tables.map((table) => `DELETE FROM "${table}"`),
    "COMMIT",
  ].join(";\n");
}

function assertEmptyD1Tables(plan, tables, command) {
  for (const table of tables) {
    if (d1Scalar(plan, command, `SELECT COUNT(*) AS value FROM "${table}"`) !== 0) {
      throw new Error(`shared-preview D1 table ${table} still contains rows after reset`);
    }
  }
}

function d1Scalar(plan, command, sql) {
  const result = command(
    "pnpm",
    [
      "exec",
      "wrangler",
      "d1",
      "execute",
      "DB",
      "--remote",
      "--env",
      TARGET,
      "--config",
      plan.dbConfigPath,
      "--json",
      "--command",
      sql,
    ],
    { cwd: plan.dbDir, capture: true },
  );
  const [{ value } = {}] = readD1Rows(result.stdout);
  if (!Number.isSafeInteger(value) || value < 0)
    throw new Error("Invalid shared-preview D1 count or version");
  return value;
}

function nextSnapshotVersion(plan, command, now) {
  const seconds = Math.floor(Date.parse(now) / 1_000);
  if (!Number.isSafeInteger(seconds) || seconds < 0)
    throw new Error("Invalid shared-preview reset time");
  // Keep the floor across an interrupted reset that deleted all Environments before reseeding.
  return d1Scalar(
    plan,
    command,
    `
    CREATE TABLE IF NOT EXISTS ${RESET_VERSION_TABLE} (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1), version INTEGER NOT NULL
    );
    INSERT INTO ${RESET_VERSION_TABLE} (singleton, version)
    VALUES (1, max(${seconds}, (SELECT coalesce(max(config_version), 0) + 1 FROM environments)))
    ON CONFLICT(singleton) DO UPDATE SET version = max(version + 1, excluded.version)
    RETURNING version AS value`,
  );
}

function drainSnapshotCleanup(plan, command, wait) {
  // A completed purge acknowledges the row. Seeding earlier could hand an
  // in-flight purge a new Environment with the same ID.
  for (let attempt = 0; attempt < 20; attempt++) {
    if (d1Scalar(plan, command, `SELECT COUNT(*) AS value FROM "${SNAPSHOT_DELETIONS}"`) === 0)
      return;
    wait();
  }
  throw new Error("shared-preview Environment snapshot cleanup did not finish");
}

function waitForMinuteSweep() {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15_000);
}

function listKvKeys(namespaceId, command) {
  const result = command(
    "pnpm",
    ["exec", "wrangler", "kv", "key", "list", "--remote", "--namespace-id", namespaceId],
    { capture: true },
  );
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new Error(`shared-preview KV ${namespaceId} key listing returned invalid JSON`);
  }
  if (!Array.isArray(parsed) || !parsed.every((entry) => typeof entry?.name === "string")) {
    throw new Error(`shared-preview KV ${namespaceId} key listing returned an invalid payload`);
  }
  return parsed.map((entry) => entry.name);
}

function requireEnvironment(names) {
  const missing = names.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    throw new Error(`shared-preview reset requires: ${missing.join(", ")}`);
  }
}

function runCommand(command, args, { cwd, capture = false } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: capture ? "utf8" : undefined,
    stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
    env: { ...process.env, TB_CLI_TELEMETRY_OPTOUT: "1", TB_VERSION_WARNING: "0" },
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`${command} ${args.join(" ")} failed with exit code ${result.status ?? 1}`);
  return result;
}

function fail(error) {
  console.error(`shared-preview:reset: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    runReset(createResetPlan(repoRoot));
  } catch (error) {
    fail(error);
  }
}
