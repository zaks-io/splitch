import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Every datasource stays free of lingering one-release FORWARD_QUERY directives
// once its Release A migration has promoted to production (SPL-857 retired all
// five SPL-855 migrations back into steady state).
export function assertPromotedForwardQueriesRemoved(root, fail) {
  const dir = join(root, "datasources");
  const datasources = readdirSync(dir)
    .filter((file) => file.endsWith(".datasource"))
    .map((file) => file.replace(/\.datasource$/u, ""))
    .sort();
  if (datasources.length === 0) {
    fail("no Tinybird datasources found under datasources/");
  }
  for (const name of datasources) {
    const contents = readFileSync(join(dir, `${name}.datasource`), "utf8");
    if (/^[\t ]*FORWARD_QUERY[\t ]*>/imu.test(contents)) {
      fail(`${name} must not retain a completed one-release migration query`);
    }
  }
}
