import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Active SPL-855 one-release schema migrations:
// - raw_events, deduped_exposures, metric_events, deduped_metric_events_state:
//   backfill targeting_key_version, numeric_fields / numeric_fields_state,
//   first_server_received_at, and any empty legacy entity_family_hash.
// - environment_exposure_status_state: preserve durable Environment
//   first-Exposure history across the raw_events + MV rebuild (beyond raw TTL).
// SPL-857 retires all five back into zero-FORWARD_QUERY steady state after
// production promotion.
const ACTIVE_SPL855_MIGRATIONS = new Set([
  "raw_events",
  "deduped_exposures",
  "metric_events",
  "deduped_metric_events_state",
  "environment_exposure_status_state",
]);

export function assertPromotedForwardQueriesRemoved(root, fail) {
  const dir = join(root, "datasources");
  const datasources = readdirSync(dir)
    .filter((file) => file.endsWith(".datasource"))
    .map((file) => file.replace(/\.datasource$/u, ""))
    .sort();
  for (const name of ACTIVE_SPL855_MIGRATIONS) {
    if (!datasources.includes(name)) {
      fail(`missing expected active SPL-855 migration datasource ${name}`);
    }
  }
  for (const name of datasources) {
    const contents = readFileSync(join(dir, `${name}.datasource`), "utf8");
    const matches = contents.match(/^[\t ]*FORWARD_QUERY[\t ]*>/gimu) ?? [];
    if (ACTIVE_SPL855_MIGRATIONS.has(name)) {
      if (matches.length !== 1) {
        fail(`${name} must retain its active SPL-855 one-release FORWARD_QUERY migration`);
      }
      continue;
    }
    if (matches.length > 0) {
      fail(`${name} must not retain a completed one-release migration query`);
    }
  }
}
