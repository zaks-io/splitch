import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  buildPanelAvailabilitySql,
  buildPanelEventDefinitionSql,
  panelEventDefinitionId,
} from "./lib/shared-preview-panel-setup.mjs";
import { buildCleanupSql, buildSeedSql, SMOKE_IDS } from "./seed-shared-preview-smoke-sql.mjs";

const NOW = "2027-01-02T00:00:00.000Z";
const APP_KEY = "panel-smoke-app-test-abc123";

test("panel setup fills only the transient App, and cleanup removes it", () => {
  const db = migratedDatabase();
  db.exec(buildSeedSql(NOW));
  const seededBefore = availability(db, SMOKE_IDS.app);
  createPanelApp(db);

  db.exec(buildPanelEventDefinitionSql(NOW, APP_KEY));
  db.exec(buildPanelAvailabilitySql(APP_KEY));

  const event = db
    .prepare(
      "SELECT app_id, state, current_published_version_id AS version FROM event_definitions WHERE id = ?",
    )
    .get(panelEventDefinitionId(APP_KEY));
  assert.deepEqual(
    { ...event },
    {
      app_id: "app_panel_test",
      state: "published",
      version: `${panelEventDefinitionId(APP_KEY)}_v1`,
    },
  );
  assert.deepEqual(availability(db, "app_panel_test"), [["control", "treatment"]]);
  assert.deepEqual(availability(db, SMOKE_IDS.app), seededBefore);

  db.exec(buildCleanupSql());
  for (const table of ["apps", "event_definitions", "event_definition_versions", "flag_configs"]) {
    const column = table === "apps" ? "id" : "app_id";
    const left = db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${column} = ?`);
    assert.equal(left.get("app_panel_test").n, 0, `cleanup left rows in ${table}`);
  }
});

test("panel setup refuses any App key outside the transient prefix", () => {
  for (const key of [
    "shared-preview-smoke",
    "panel-smoke-app-",
    "panel-smoke-app-x'; DROP TABLE apps",
  ]) {
    assert.throws(() => buildPanelAvailabilitySql(key), /not a transient panel smoke App/);
    assert.throws(() => buildPanelEventDefinitionSql(NOW, key), /not a transient panel smoke App/);
  }
});

function migratedDatabase() {
  const directory = new URL("../packages/db/migrations/", import.meta.url);
  const db = new DatabaseSync(":memory:");
  for (const name of readdirSync(directory)
    .filter((file) => file.endsWith(".sql"))
    .sort()) {
    db.exec(readFileSync(new URL(name, directory), "utf8"));
  }
  return db;
}

function createPanelApp(db) {
  db.exec(`
INSERT INTO apps (id, organization_id, name, key, created_at, updated_at, created_by)
VALUES ('app_panel_test', '${SMOKE_IDS.org}', 'Panel', '${APP_KEY}', '${NOW}', '${NOW}', '${SMOKE_IDS.user}');
INSERT INTO environments (id, app_id, key, name, policy, created_at, updated_at, created_by, config_version)
SELECT 'env_panel_test', 'app_panel_test', key, name, policy, created_at, updated_at, created_by, config_version
FROM environments WHERE id = '${SMOKE_IDS.envDev}';
INSERT INTO flags (id, app_id, key, name, schema, default_variant_id, created_at, updated_at, created_by, updated_by)
SELECT 'flag_panel_test', 'app_panel_test', key, name, schema, 'var_panel_control', created_at, updated_at, created_by, updated_by
FROM flags WHERE id = '${SMOKE_IDS.flag}';
INSERT INTO variants (id, flag_id, name, value, created_at)
VALUES ('var_panel_control', 'flag_panel_test', 'control', 'false', '${NOW}'),
  ('var_panel_treatment', 'flag_panel_test', 'treatment', 'true', '${NOW}');
INSERT INTO flag_configs (id, app_id, environment_id, flag_id, enabled, available_variant_names, default_variant_id, created_at, updated_at)
VALUES ('fcfg_panel_test', 'app_panel_test', 'env_panel_test', 'flag_panel_test', 1, '[]', 'var_panel_control', '${NOW}', '${NOW}');
`);
}

function availability(db, appId) {
  return db
    .prepare(
      "SELECT available_variant_names AS names FROM flag_configs WHERE app_id = ? ORDER BY id",
    )
    .all(appId)
    .map((row) => JSON.parse(row.names).sort());
}
