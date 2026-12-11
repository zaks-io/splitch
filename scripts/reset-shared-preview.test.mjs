import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createResetPlan } from "./lib/shared-preview-reset-plan.mjs";
import { runReset } from "./reset-shared-preview.mjs";

const PREVIEW_KV = "preview-kv";
const PREVIEW_D1 = "preview-d1";
const PRODUCTION_KV = "production-kv";
const PRODUCTION_D1 = "production-d1";
const LOCAL_KV = "fixture-local-kv";
const LOCAL_D1 = "fixture-local-d1";

test("builds a mutation plan from positively identified shared-preview resources only", () => {
  const root = createFixture();
  const plan = createResetPlan(root);

  assert.deepEqual(plan.kvIds, [PREVIEW_KV]);
  assert.equal(plan.d1Id, PREVIEW_D1);
});

for (const [kind, options, message] of [
  [
    "KV production overlap",
    { previewKv: PRODUCTION_KV },
    /overlaps a production or local resource identifier/,
  ],
  [
    "KV local overlap",
    { previewKv: LOCAL_KV },
    /overlaps a production or local resource identifier/,
  ],
  [
    "D1 production overlap",
    { previewD1: PRODUCTION_D1 },
    /overlaps a production or local resource identifier/,
  ],
  [
    "D1 local overlap",
    { previewD1: LOCAL_D1 },
    /overlaps a production or local resource identifier/,
  ],
]) {
  test(`rejects a preview ${kind}`, () => {
    assert.throws(() => createResetPlan(createFixture(options)), message);
  });
}

test("runs only preview-scoped reset commands and Copy Pipe on demand", () => {
  const root = createFixture();
  const calls = [];
  const plan = createResetPlan(root);
  const db = new DatabaseSync(":memory:");
  db.exec(
    "CREATE TABLE environments(config_version INTEGER); INSERT INTO environments VALUES(1900000000)",
  );
  let cleanupChecks = 0;
  let cleanupWaits = 0;
  const previous = { ...process.env };
  Object.assign(process.env, {
    CLOUDFLARE_API_TOKEN: "test",
    CLOUDFLARE_ACCOUNT_ID: "test",
    TB_TOKEN: "test",
    TB_HOST: "https://api.example.test",
  });

  try {
    runReset(plan, {
      now: () => "2026-07-18T00:00:00.000Z",
      wait() {
        cleanupWaits++;
      },
      command(command, args, options = {}) {
        calls.push({ command, args, options });
        if (command === "tb" && args.includes("ls")) {
          return { stdout: "shared_preview\n" };
        }
        const d1 = fixtureD1Result(args, db, () => ++cleanupChecks === 1);
        if (d1) return d1;
        if (args.includes("key") && args.includes("list")) return fixtureKvResult(calls);
        return { stdout: "" };
      },
    });
  } finally {
    db.close();
    for (const name of Object.keys(process.env)) {
      if (!(name in previous)) delete process.env[name];
    }
    Object.assign(process.env, previous);
  }

  const rendered = calls.flatMap(({ command, args }) => [command, ...args]).join(" ");
  assert.equal(cleanupWaits, 1);
  assert.equal(cleanupChecks, 2);
  assert.doesNotMatch(
    rendered,
    /(?:DELETE FROM|COUNT\(\*\) AS value FROM) "shared_preview_snapshot_version"/,
  );
  assert.doesNotMatch(rendered, /DELETE FROM "environment_snapshot_(?:deletions|totals)"/);
  assert.match(rendered, /shared-preview:seed-smoke --config-version=1900000001/);
  assert.match(rendered, /--env shared-preview/);
  assert.match(rendered, /--branch=shared_preview copy run cp_deduped_exposures --wait --param/);
  assert.doesNotMatch(rendered, /copy run cp_deduped_exposures .*--yes/);
  assert.doesNotMatch(rendered, /cron|schedule/i);
  assert.doesNotMatch(rendered, /sqlite_sequence/);
  assert.doesNotMatch(rendered, new RegExp(PRODUCTION_KV));
  assert.doesNotMatch(rendered, new RegExp(PRODUCTION_D1));
  assert.doesNotMatch(rendered, /--env production/);
  assert.doesNotMatch(rendered, /--local/);
  for (const call of calls.filter(
    (call) => call.args.includes("kv") && call.args.includes("key"),
  )) {
    assert.ok(call.args.includes("--remote"));
  }
  assert.match(rendered, /SELECT COUNT\(\*\) AS value FROM "apps"/);
  for (const call of calls.filter(
    (call) =>
      call.args.includes("d1") &&
      call.args.includes("execute") &&
      (call.args.some((arg) => arg.includes("sqlite_master")) ||
        call.args.some((arg) => arg.includes("COUNT(*)"))),
  )) {
    assert.ok(call.args.includes("--json"));
  }
});

function fixtureKvResult(calls) {
  const callsToList = calls.filter(({ args }) => args.includes("key") && args.includes("list"));
  return { stdout: JSON.stringify(callsToList.length === 1 ? [{ name: "preview-key" }] : []) };
}

function fixtureD1Result(args, db, firstCleanupCheck) {
  const sql = args[args.indexOf("--command") + 1];
  if (sql?.includes("sqlite_master")) {
    return {
      stdout: JSON.stringify([
        {
          results: [
            { name: "apps" },
            { name: "shared_preview_snapshot_version" },
            { name: "environments" },
            { name: "environment_snapshot_deletions" },
            { name: "environment_snapshot_state" },
            { name: "d1_migrations" },
            { name: "sqlite_sequence" },
          ],
        },
      ]),
    };
  }
  if (sql?.includes("max(config_version)")) {
    const [create, allocate] = sql.split(";");
    db.exec(create);
    const allocation = db.prepare(allocate).get();
    db.exec("DELETE FROM environments");
    assert.equal(db.prepare(allocate).get().value, allocation.value + 1);
    return { stdout: JSON.stringify([{ results: [allocation] }]) };
  }
  if (sql?.includes("COUNT(*)")) {
    const isCleanup = sql.includes("environment_snapshot_deletions");
    const value = isCleanup && firstCleanupCheck() ? 1 : 0;
    return { stdout: JSON.stringify([{ results: [{ value }] }]) };
  }
}

test("keeps only the verified live Assignment proof and clears user keys", (t) => {
  const state = `ready:${"a".repeat(64)}`;
  const proofKey = `assignment-legacy-proof:${state}`;
  const olderProof = `assignment-legacy-proof:ready:${"b".repeat(64)}`;
  const assignment = `assignment:app:user:local-v1:${"c".repeat(64)}`;
  const unrelated = "other-preview-kv";
  setResetEnv(t, state);
  const plan = createResetPlan(createFixture({ assignment: true, unrelated }));
  assert.equal(plan.assignmentKvId, PREVIEW_KV);

  const keys = new Map([
    [PREVIEW_KV, new Set([proofKey, olderProof, assignment])],
    [unrelated, new Set([proofKey])],
  ]);
  const deleted = [];
  runReset(plan, {
    command(command, args) {
      const namespace = args[args.indexOf("--namespace-id") + 1];
      if (args[2] === "deployments") return deployment();
      if (args[2] === "versions") return deployedState(state);
      if (args[2] === "d1" && args.includes("--json")) {
        return { stdout: JSON.stringify([{ results: [] }]) };
      }
      if (args[2] !== "kv") return { stdout: "" };
      if (args[4] === "get") {
        assert.equal(namespace, PREVIEW_KV);
        assert.equal(args[5], proofKey);
        return { stdout: keys.get(namespace).has(proofKey) ? state : "" };
      }
      if (args[4] === "list") {
        return { stdout: JSON.stringify([...keys.get(namespace)].map((name) => ({ name }))) };
      }
      assert.equal(args[4], "delete");
      deleted.push([namespace, args[5]]);
      keys.get(namespace).delete(args[5]);
      return { stdout: "" };
    },
  });
  assert.deepEqual(
    deleted.sort(),
    [
      [PREVIEW_KV, olderProof],
      [PREVIEW_KV, assignment],
      [unrelated, proofKey],
    ].sort(),
  );
  assert.deepEqual([...keys.get(PREVIEW_KV)], [proofKey]);
});

test("refuses to reset when configured proof differs from the live Evaluation binding", (t) => {
  const state = `ready:${"a".repeat(64)}`;
  setResetEnv(t, state);
  assert.throws(
    () =>
      runReset(createResetPlan(createFixture({ assignment: true })), {
        command(command, args) {
          if (args[2] === "kv" && args[4] === "get") return { stdout: state };
          if (args[2] === "deployments") return deployment();
          if (args[2] === "versions") return deployedState(`ready:${"b".repeat(64)}`);
          assert.fail(`reset attempted mutation via ${command}`);
        },
      }),
    /active Evaluation version does not use the configured Assignment proof/,
  );
});

function setResetEnv(t, state) {
  const values = {
    ASSIGNMENT_LEGACY_STATE: state,
    CLOUDFLARE_API_TOKEN: "test",
    CLOUDFLARE_ACCOUNT_ID: "test",
    TB_TOKEN: "test",
    TB_HOST: "https://api.example.test",
  };
  for (const [name, value] of Object.entries(values)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
}

function deployment() {
  return { stdout: JSON.stringify({ versions: [{ version_id: "live", percentage: 100 }] }) };
}

function deployedState(state) {
  return {
    stdout: JSON.stringify({
      resources: {
        bindings: [
          { name: "ASSIGNMENT_LEGACY_STATE", type: "plain_text", text: state },
          { name: "ASSIGNMENTS_KV", type: "kv_namespace", namespace_id: PREVIEW_KV },
        ],
      },
    }),
  };
}

function createFixture({
  previewKv = PREVIEW_KV,
  previewD1 = PREVIEW_D1,
  assignment,
  unrelated,
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "splitch-reset-preview-test-"));
  const appDir = join(root, "apps", "test-api");
  const dbDir = join(root, "packages", "db");
  mkdirSync(appDir, { recursive: true });
  mkdirSync(dbDir, { recursive: true });
  writeFileSync(
    join(appDir, "wrangler.jsonc"),
    JSON.stringify({
      name: assignment ? "splitch-evaluation-api" : "splitch-test-api",
      kv_namespaces: [{ binding: "SESSION_STORE", id: LOCAL_KV }],
      d1_databases: [{ binding: "DB", database_id: LOCAL_D1 }],
      env: {
        "shared-preview": {
          name: "splitch-test-api-shared-preview",
          vars: { SPLITCH_PLATFORM_TARGET: "shared-preview" },
          kv_namespaces: [
            { binding: assignment ? "ASSIGNMENTS_KV" : "SESSION_STORE", id: previewKv },
            ...(unrelated ? [{ binding: "SESSION_STORE", id: unrelated }] : []),
          ],
          d1_databases: [{ binding: "DB", database_id: previewD1 }],
        },
        production: {
          kv_namespaces: [{ binding: "SESSION_STORE", id: PRODUCTION_KV }],
          d1_databases: [{ binding: "DB", database_id: PRODUCTION_D1 }],
        },
      },
    }),
  );
  writeFileSync(
    join(dbDir, "wrangler.jsonc"),
    JSON.stringify({
      d1_databases: [{ binding: "DB", database_id: LOCAL_D1 }],
      env: {
        "shared-preview": { d1_databases: [{ binding: "DB", database_id: previewD1 }] },
        production: { d1_databases: [{ binding: "DB", database_id: PRODUCTION_D1 }] },
      },
    }),
  );
  return root;
}
