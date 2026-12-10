import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const workflow = readFileSync(".github/workflows/nightly-verify.yml", "utf8");
const SHA = "a".repeat(40);
const DAY = 86_400;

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

test("nightly verify freshness check runs across 8 consecutive schedules without skips or cron jitter delaying day 7", () => {
  // Day 0 runs at 08:48 UTC and day 7 checks at 08:47 UTC (1 minute earlier due
  // to cron jitter): comparing UTC calendar dates guarantees day 7 still runs.
  const day0Epoch = Date.parse("2026-12-01T08:48:00Z") / 1000;
  const runs = [];
  const jobsByRunId = new Map();
  let nextRunId = 100;

  for (let day = 0; day < 8; day += 1) {
    const nowEpoch = day === 0 ? day0Epoch : day0Epoch + day * DAY - 60;
    const result = runFreshnessStep({
      eventName: "schedule",
      nowEpoch,
      routes: buildApiRoutes(runs, jobsByRunId),
    });
    assert.equal(result.status, 0, result.stderr);
    const expectedRun = day === 0 || day === 7;
    assert.equal(
      result.shouldRun,
      String(expectedRun),
      `day ${day} expected should_run=${expectedRun}`,
    );

    const runId = nextRunId++;
    runs.unshift({
      conclusion: "success",
      created_at: new Date(nowEpoch * 1000).toISOString().replace(".000Z", "Z"),
      head_sha: SHA,
      id: runId,
    });
    jobsByRunId.set(runId, {
      jobs: [
        {
          steps: [
            {
              conclusion: expectedRun ? "success" : "skipped",
              name: "Verify (forced, no cache reads)",
            },
          ],
        },
      ],
    });
  }
});

test("nightly verify freshness check fails open on manual dispatch, HTTP errors, and malformed JSON", () => {
  const manual = runFreshnessStep({ eventName: "workflow_dispatch", nowEpoch: 1_796_114_820 });
  assert.equal(manual.status, 0, manual.stderr);
  assert.equal(manual.shouldRun, "true");

  const httpError = runFreshnessStep({
    eventName: "schedule",
    nowEpoch: 1_796_114_820,
    routes: {
      [`https://api.example.test/repos/zaks-io/splitch/actions/workflows/nightly-verify.yml/runs?branch=main&head_sha=${SHA}&status=success&per_page=30`]:
        { ok: false, body: "" },
    },
  });
  assert.equal(httpError.status, 0, httpError.stderr);
  assert.equal(httpError.shouldRun, "true");

  const badJson = runFreshnessStep({
    eventName: "schedule",
    nowEpoch: 1_796_114_820,
    routes: {
      [`https://api.example.test/repos/zaks-io/splitch/actions/workflows/nightly-verify.yml/runs?branch=main&head_sha=${SHA}&status=success&per_page=30`]:
        { ok: true, body: "{not valid json" },
    },
  });
  assert.equal(badJson.status, 0, badJson.stderr);
  assert.equal(badJson.shouldRun, "true");
});

function buildApiRoutes(runs, jobsByRunId) {
  const routes = {
    [`https://api.example.test/repos/zaks-io/splitch/actions/workflows/nightly-verify.yml/runs?branch=main&head_sha=${SHA}&status=success&per_page=30`]:
      { ok: true, body: JSON.stringify({ workflow_runs: runs }) },
  };
  for (const [id, jobs] of jobsByRunId.entries()) {
    routes[`https://api.example.test/repos/zaks-io/splitch/actions/runs/${id}/jobs?per_page=100`] =
      {
        ok: true,
        body: JSON.stringify(jobs),
      };
  }
  return routes;
}

function extractFreshnessScript() {
  const match = workflow.match(/id: freshness\n[\s\S]*?run: \|\n([\s\S]*?)\n\n {6}# Full history/);
  assert.ok(match, "freshness step script must exist");
  return match[1].replace(/^ {10}/gmu, "");
}

function runFreshnessStep({ eventName, nowEpoch, routes = {} }) {
  const dir = mkdtempSync(join(tmpdir(), "splitch-nightly-freshness-"));
  try {
    const binDir = join(dir, "bin");
    const outputFile = join(dir, "github-output");
    const summaryFile = join(dir, "github-summary");
    const routesFile = join(dir, "routes.json");
    writeFileSync(outputFile, "");
    writeFileSync(summaryFile, "");
    writeFileSync(routesFile, JSON.stringify(routes));
    const scriptFile = join(dir, "freshness.sh");
    writeFileSync(scriptFile, extractFreshnessScript());

    const curlBin = join(binDir, "curl");
    const dateBin = join(binDir, "date");
    mkdirSync(binDir, { recursive: true });

    writeFileSync(
      curlBin,
      `#!${process.execPath}
import { readFileSync } from "node:fs";
const url = process.argv[process.argv.length - 1];
const routes = JSON.parse(readFileSync(process.env.FAKE_CURL_ROUTES, "utf8"));
const hit = routes[url];
if (!hit || !hit.ok) process.exit(22);
process.stdout.write(hit.body);
`,
    );
    writeFileSync(
      dateBin,
      `#!${process.execPath}
const args = process.argv.slice(2);
if (args.join(" ") === "-u +%s") {
  process.stdout.write(\`\${process.env.FAKE_NOW_EPOCH}\\n\`);
  process.exit(0);
}
const dIndex = args.indexOf("-d");
if (dIndex !== -1 && args[dIndex + 1]) {
  const ms = Date.parse(args[dIndex + 1]);
  if (Number.isNaN(ms)) process.exit(1);
  process.stdout.write(\`\${Math.floor(ms / 1000)}\\n\`);
  process.exit(0);
}
process.exit(1);
`,
    );
    chmodSync(curlBin, 0o755);
    chmodSync(dateBin, 0o755);

    const result = spawnSync("bash", [scriptFile], {
      encoding: "utf8",
      env: {
        ...process.env,
        FAKE_CURL_ROUTES: routesFile,
        FAKE_NOW_EPOCH: String(nowEpoch),
        GH_TOKEN: "test-token",
        GITHUB_API_URL: "https://api.example.test",
        GITHUB_OUTPUT: outputFile,
        GITHUB_REPOSITORY: "zaks-io/splitch",
        GITHUB_RUN_ID: "9999",
        GITHUB_SHA: SHA,
        GITHUB_STEP_SUMMARY: summaryFile,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        TRIGGER_EVENT: eventName,
      },
    });
    const output = readFileSync(outputFile, "utf8");
    const shouldRun = output.match(/^should_run=(true|false)$/mu)?.[1];
    return { shouldRun, status: result.status, stderr: result.stderr, stdout: result.stdout };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
