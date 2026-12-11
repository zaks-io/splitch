import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

function collectDatasourceFiles(root) {
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".datasource")) {
        files.push(fullPath);
      }
    }
  };
  walk(root);
  return files.sort();
}

// Every deployable Tinybird datasource under infra/tinybird (root or any
// subdirectory) stays free of lingering one-release FORWARD_QUERY directives
// once its Release A migration has promoted to production (SPL-857 retired all
// five SPL-855 migrations back into steady state).
export function assertPromotedForwardQueriesRemoved(root, fail) {
  const files = collectDatasourceFiles(root);
  if (files.length === 0) {
    fail(`no Tinybird datasources found under ${root}`);
  }
  for (const filePath of files) {
    const contents = readFileSync(filePath, "utf8");
    if (/^[\t ]*FORWARD_QUERY[\t ]*>/imu.test(contents)) {
      const label = relative(root, filePath)
        .replace(/\\/gu, "/")
        .replace(/\.datasource$/u, "");
      fail(`${label} must not retain a completed one-release migration query`);
    }
  }
}
