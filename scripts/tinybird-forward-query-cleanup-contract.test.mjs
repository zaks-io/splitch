import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertPromotedForwardQueriesRemoved } from "./lib/tinybird-forward-query-cleanup-contract.mjs";

const PROMOTED_DATASOURCES = ["environment_exposure_status_state"];
const ACTIVE_SPL855_DATASOURCES = [
  "raw_events",
  "deduped_exposures",
  "metric_events",
  "deduped_metric_events_state",
];
const ALL_DATASOURCES = [...PROMOTED_DATASOURCES, ...ACTIVE_SPL855_DATASOURCES];
const fail = (message) => {
  throw new Error(message);
};

test("promoted datasource migrations are absent and active SPL-855 migrations are present", () => {
  assert.doesNotThrow(() => assertPromotedForwardQueriesRemoved("infra/tinybird", fail));
});

test("a stale promoted migration fails the contract", (t) => {
  const directives = ["FORWARD_QUERY >", "  FORWARD_QUERY   >", "\tforward_query >"];
  for (const name of PROMOTED_DATASOURCES) {
    for (const directive of directives) {
      const root = copyDatasources(t);
      const path = join(root, "datasources", `${name}.datasource`);
      writeFileSync(
        path,
        `${readFileSync(path, "utf8").trimEnd()}\n\n${directive}\n    SELECT 1\n`,
      );
      assert.throws(
        () => assertPromotedForwardQueriesRemoved(root, fail),
        new RegExp(`${name} must not retain its completed one-release migration query`, "u"),
      );
    }
  }
});

test("removing an active SPL-855 migration before promotion fails the contract", (t) => {
  for (const name of ACTIVE_SPL855_DATASOURCES) {
    const root = copyDatasources(t);
    const path = join(root, "datasources", `${name}.datasource`);
    const stripped = readFileSync(path, "utf8").replace(
      /\n#[^\n]*\n#[^\n]*\nFORWARD_QUERY[\s\S]*$/u,
      "\n",
    );
    writeFileSync(path, stripped);
    assert.throws(
      () => assertPromotedForwardQueriesRemoved(root, fail),
      new RegExp(`${name} must retain its active SPL-855 one-release FORWARD_QUERY migration`, "u"),
    );
  }
});

function copyDatasources(t) {
  const root = mkdtempSync(join(tmpdir(), "splitch-tinybird-forward-query-cleanup-"));
  const destination = join(root, "datasources");
  mkdirSync(destination);
  t.after(() => rmSync(root, { force: true, recursive: true }));
  for (const name of ALL_DATASOURCES) {
    writeFileSync(
      join(destination, `${name}.datasource`),
      readFileSync(`infra/tinybird/datasources/${name}.datasource`, "utf8"),
    );
  }
  return root;
}
