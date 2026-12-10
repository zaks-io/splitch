import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const workflow = readFileSync(".github/workflows/nightly-verify.yml", "utf8");

test("nightly forced verify runs on schedule and manual dispatch only", () => {
  assert.match(workflow, /schedule:\n\s+- cron: "47 8 \* \* \*"/);
  assert.match(workflow, /workflow_dispatch:/);
  assert.doesNotMatch(workflow, /pull_request:/);
  assert.doesNotMatch(workflow, /\n {2}push:/);
});

test("nightly verify forces execution and rewrites signed cache entries", () => {
  assert.match(workflow, /TURBO_FORCE: "true"/);
  assert.match(workflow, /TURBO_TOKEN: \$\{\{ secrets\.TURBO_TOKEN \}\}/);
  assert.match(workflow, /TURBO_TEAM: \$\{\{ vars\.TURBO_TEAM \}\}/);
  assert.match(
    workflow,
    /TURBO_REMOTE_CACHE_SIGNATURE_KEY: \$\{\{ secrets\.TURBO_REMOTE_CACHE_SIGNATURE_KEY \}\}/,
  );
  assert.match(workflow, /run: node scripts\/check-turbo-remote-cache-env\.mjs --required/);
  assert.match(workflow, /SPLITCH_PLATFORM_TARGET: pr-ci/);
  // consumer-smoke is cache:false, so it was evicted from per-PR verify:ci
  // and must keep running here or it runs nowhere.
  assert.match(workflow, /run: pnpm verify:ci "@splitch\/sdk#test:consumer-smoke"/);
  assert.doesNotMatch(workflow, /Install Tinybird CLI|tinybird\.co/);
});

test("nightly verify checks out the cli-v* tags the request-contract gate anchors on", () => {
  assert.match(workflow, /actions\/checkout@[0-9a-f]{40} # v[\d.]+\n\s+with:\n\s+fetch-depth: 0/);
});

test("nightly verify is signal-only and cannot mutate anything", () => {
  assert.match(workflow, /permissions:\n {2}contents: read\n {2}actions: read/);
  assert.match(workflow, /runs-on: ubuntu-24\.04/);
  assert.doesNotMatch(workflow, /blacksmith-/);
  assert.doesNotMatch(workflow, /deploy|secrets: inherit|CLOUDFLARE_API_TOKEN/);
});

test("nightly verify skips scheduled reruns when main already passed within 7 days", () => {
  assert.match(workflow, /id: freshness/);
  assert.match(workflow, /if \[ "\$TRIGGER_EVENT" != "schedule" \]; then/);
  assert.match(workflow, /if: steps\.freshness\.outputs\.should_run == 'true'/);
});
