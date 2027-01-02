/**
 * What the Control Panel cannot yet do for the App its golden path creates.
 *
 * It cannot create the Event Definition a Metric needs (SPL-460), and its availability switches
 * save nothing on a Flag whose Variants were never listed, which a Run then refuses (SPL-201).
 * Both are written straight to the preview database, so a pass does not prove a person can do
 * them. Transient App cleanup removes the rows with the App.
 */
import { createHash } from "node:crypto";
import { SMOKE_IDS } from "../seed-shared-preview-smoke-sql.mjs";

export function panelEventDefinitionId(appKey) {
  return `event_def_${appKey}`;
}

export function buildPanelEventDefinitionSql(now, appKey, orgId = SMOKE_IDS.org) {
  const id = panelEventDefinitionId(appKey);
  const versionId = `${id}_v1`;
  const schema = JSON.stringify({ dimensions: [], entityType: "user", fields: [] });
  const schemaHash = `sha256:${createHash("sha256").update(schema).digest("hex")}`;
  const app = transientApp(appKey, orgId);
  return `
INSERT INTO event_definitions (id, app_id, name, family, display_name, state, current_published_version_id, created_at, updated_at)
SELECT '${id}', id, 'panel_smoke_converted', 'metric', 'Panel smoke converted', 'published', '${versionId}', '${now}', '${now}' ${app};

INSERT INTO event_definition_versions (id, app_id, event_definition_id, version, schema_hash, entity_type, fields, dimensions, published_at)
SELECT '${versionId}', id, '${id}', 1, '${schemaHash}', 'user', '[]', '[]', '${now}' ${app};
`;
}

/** Lists every Variant of the App's Flags in each of its Environments. */
export function buildPanelAvailabilitySql(appKey, orgId = SMOKE_IDS.org) {
  return `
UPDATE flag_configs
SET available_variant_names = (
  SELECT json_group_array(name) FROM variants WHERE variants.flag_id = flag_configs.flag_id
)
WHERE app_id = (SELECT id ${transientApp(appKey, orgId)});
`;
}

function transientApp(appKey, orgId) {
  if (!/^panel-smoke-app-[a-z0-9-]+$/.test(appKey)) {
    throw new Error(`not a transient panel smoke App key: ${appKey}`);
  }
  return `FROM apps WHERE key = '${appKey}' AND organization_id = '${orgId}'`;
}
