import { readFileSync } from "node:fs";
import { join } from "node:path";

const PROMOTED_DATASOURCES = ["environment_exposure_status_state"];

// Active SPL-855 one-release schema migrations (targeting_key_version,
// numeric_fields / numeric_fields_state, first_server_received_at, and empty
// legacy entity_family_hash backfill). SPL-857 retires these back into
// PROMOTED_DATASOURCES once SPL-855 has deployed to production.
const ACTIVE_SPL855_MIGRATIONS = [
  "raw_events",
  "deduped_exposures",
  "metric_events",
  "deduped_metric_events_state",
];

export function assertPromotedForwardQueriesRemoved(root, fail) {
  for (const name of PROMOTED_DATASOURCES) {
    const contents = readFileSync(join(root, "datasources", `${name}.datasource`), "utf8");
    if (/^[\t ]*FORWARD_QUERY[\t ]*>/imu.test(contents)) {
      fail(`${name} must not retain its completed one-release migration query`);
    }
  }
  for (const name of ACTIVE_SPL855_MIGRATIONS) {
    const contents = readFileSync(join(root, "datasources", `${name}.datasource`), "utf8");
    const matches = contents.match(/^[\t ]*FORWARD_QUERY[\t ]*>/gimu) ?? [];
    if (matches.length !== 1) {
      fail(`${name} must retain its active SPL-855 one-release FORWARD_QUERY migration`);
    }
  }
}
