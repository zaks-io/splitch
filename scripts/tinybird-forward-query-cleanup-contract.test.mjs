import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertPromotedForwardQueriesRemoved } from "./lib/tinybird-forward-query-cleanup-contract.mjs";

const DATASOURCES = readdirSync("infra/tinybird/datasources")
  .filter((entry) => entry.endsWith(".datasource"))
  .map((entry) => entry.replace(/\.datasource$/u, ""))
  .sort();

const fail = (message) => {
  throw new Error(message);
};

test("no committed Tinybird datasource retains a completed one-release FORWARD_QUERY", () => {
  assert.ok(DATASOURCES.length > 0);
  assert.doesNotThrow(() => assertPromotedForwardQueriesRemoved("infra/tinybird", fail));
});

test("a stale promoted FORWARD_QUERY on any datasource fails the contract", (t) => {
  const directives = ["FORWARD_QUERY >", "  FORWARD_QUERY   >", "\tforward_query >"];
  for (const name of DATASOURCES) {
    for (const directive of directives) {
      const root = copyDatasources(t);
      const path = join(root, "datasources", `${name}.datasource`);
      writeFileSync(
        path,
        `${readFileSync(path, "utf8").trimEnd()}\n\n${directive}\n    SELECT 1\n`,
      );
      assert.throws(
        () => assertPromotedForwardQueriesRemoved(root, fail),
        new RegExp(
          `datasources/${name} must not retain a completed one-release migration query`,
          "u",
        ),
      );
    }
  }
});

test("a stale FORWARD_QUERY on a root-level or custom-subdirectory datasource fails the contract", (t) => {
  for (const relPath of ["events.datasource", "custom/events.datasource"]) {
    const root = copyDatasources(t);
    const fullPath = join(root, relPath);
    if (relPath.includes("/")) {
      mkdirSync(join(root, "custom"), { recursive: true });
    }
    writeFileSync(fullPath, "SCHEMA >\n    `id` String\n\nFORWARD_QUERY >\n    SELECT id\n");
    const expectedLabel = relPath.replace(/\.datasource$/u, "");
    assert.throws(
      () => assertPromotedForwardQueriesRemoved(root, fail),
      new RegExp(`${expectedLabel} must not retain a completed one-release migration query`, "u"),
    );
  }
});

function copyDatasources(t) {
  const root = mkdtempSync(join(tmpdir(), "splitch-tinybird-forward-query-cleanup-"));
  const destination = join(root, "datasources");
  mkdirSync(destination);
  t.after(() => rmSync(root, { force: true, recursive: true }));
  for (const file of readdirSync("infra/tinybird/datasources").filter((entry) =>
    entry.endsWith(".datasource"),
  )) {
    writeFileSync(
      join(destination, file),
      readFileSync(join("infra/tinybird/datasources", file), "utf8"),
    );
  }
  return root;
}
