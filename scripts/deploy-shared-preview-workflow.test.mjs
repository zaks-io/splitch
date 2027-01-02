import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const workflow = readFileSync(".github/workflows/deploy-shared-preview.yml", "utf8");
const SHA = "a".repeat(40);
const STALE_SHA = "b".repeat(40);
const HEALTH_ROUTES = [
  ["splitch-marketing", "https://preview.splitch.dev/health"],
  ["splitch-control-panel", "https://app.preview.splitch.dev/health"],
  ["splitch-control-plane-api", "https://api.preview.splitch.dev/health"],
  ["splitch-auth-api", "https://auth.preview.splitch.dev/health"],
  ["splitch-evaluation-api", "https://edge.preview.splitch.dev/health"],
  ["splitch-event-ingest-api", "https://ingest.preview.splitch.dev/health"],
  ["splitch-mcp-server", "https://mcp.preview.splitch.dev/health"],
];

test("shared-preview freshness skips only when every public Worker matches AND a prior run completed deploy", () => {
  const fullFleet = buildFleetRoutes(SHA, { completedDeploy: true });
  const skip = runFreshnessStep({ eventName: "schedule", routes: fullFleet });
  assert.equal(skip.status, 0, skip.stderr);
  assert.equal(skip.shouldDeploy, "false");

  const manual = runFreshnessStep({ eventName: "workflow_dispatch", routes: fullFleet });
  assert.equal(manual.status, 0, manual.stderr);
  assert.equal(manual.shouldDeploy, "true");
});

test("shared-preview freshness deploys when Auth is updated but MCP is stale", () => {
  const mixedFleet = buildFleetRoutes(SHA, {
    completedDeploy: true,
    overrides: {
      "https://mcp.preview.splitch.dev/health": healthJson("splitch-mcp-server", STALE_SHA),
    },
  });
  const result = runFreshnessStep({ eventName: "schedule", routes: mixedFleet });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.shouldDeploy, "true");
});

test("shared-preview freshness deploys when health checks match but no prior deploy step succeeded", () => {
  const noCompletedDeploy = buildFleetRoutes(SHA, { completedDeploy: false });
  const result = runFreshnessStep({ eventName: "schedule", routes: noCompletedDeploy });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.shouldDeploy, "true");
});

test("shared-preview freshness follows pagination when earlier pages hold only skipped runs", () => {
  const skippedRuns = Array.from({ length: 100 }, (_, i) => ({
    conclusion: "success",
    head_sha: SHA,
    id: 200 + i,
  }));
  const overrides = {
    [`https://api.example.test/repos/zaks-io/splitch/actions/workflows/deploy-shared-preview.yml/runs?branch=main&head_sha=${SHA}&status=success&per_page=100&page=1`]:
      { ok: true, body: JSON.stringify({ workflow_runs: skippedRuns }) },
    [`https://api.example.test/repos/zaks-io/splitch/actions/workflows/deploy-shared-preview.yml/runs?branch=main&head_sha=${SHA}&status=success&per_page=100&page=2`]:
      {
        ok: true,
        body: JSON.stringify({
          workflow_runs: [{ conclusion: "success", head_sha: SHA, id: 42 }],
        }),
      },
  };
  for (const run of skippedRuns) {
    overrides[
      `https://api.example.test/repos/zaks-io/splitch/actions/runs/${run.id}/jobs?per_page=100`
    ] = {
      ok: true,
      body: JSON.stringify({
        jobs: [{ steps: [{ conclusion: "skipped", name: "Deploy shared preview" }] }],
      }),
    };
  }
  const paged = buildFleetRoutes(SHA, { completedDeploy: true, overrides });
  const result = runFreshnessStep({ eventName: "schedule", routes: paged });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.shouldDeploy, "false");
});

test("shared-preview freshness fails open before authorize timeout when pagination exceeds its deadline", () => {
  const fleet = buildFleetRoutes(SHA, { completedDeploy: true });
  const result = runFreshnessStep({
    dateStepSeconds: 65,
    eventName: "schedule",
    routes: fleet,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.shouldDeploy, "true");
});

test("shared-preview freshness fails open on malformed JSON or HTTP errors", () => {
  const badHealth = buildFleetRoutes(SHA, {
    completedDeploy: true,
    overrides: { "https://api.preview.splitch.dev/health": { ok: true, body: "{bad json" } },
  });
  const badHealthResult = runFreshnessStep({ eventName: "schedule", routes: badHealth });
  assert.equal(badHealthResult.status, 0, badHealthResult.stderr);
  assert.equal(badHealthResult.shouldDeploy, "true");

  const badApi = buildFleetRoutes(SHA, {
    completedDeploy: true,
    overrides: {
      [`https://api.example.test/repos/zaks-io/splitch/actions/workflows/deploy-shared-preview.yml/runs?branch=main&head_sha=${SHA}&status=success&per_page=100&page=1`]:
        { ok: true, body: "{not json" },
    },
  });
  const badApiResult = runFreshnessStep({ eventName: "schedule", routes: badApi });
  assert.equal(badApiResult.status, 0, badApiResult.stderr);
  assert.equal(badApiResult.shouldDeploy, "true");
});

test("no hosted journey depends on another, and none can block the deploy", () => {
  for (const id of ["dark_launch", "safe_delivery", "browser"]) {
    const step = workflow.split("      - name: ").find((text) => text.includes(`id: ${id}\n`));
    assert.ok(step, `workflow has no ${id} step`);
    assert.match(step, /if: steps\.smoke\.outcome == 'success'\n/u);
    assert.match(step, /continue-on-error: true\n/u);
  }
});

function healthJson(service, deployedCommitSha) {
  return {
    ok: true,
    body: JSON.stringify({
      ok: true,
      platformTarget: "shared-preview",
      service,
      deployedCommitSha,
    }),
  };
}

function buildFleetRoutes(sha, { completedDeploy, overrides = {} }) {
  const routes = {};
  for (const [service, url] of HEALTH_ROUTES) {
    routes[url] = healthJson(service, sha);
  }
  const runsUrl = `https://api.example.test/repos/zaks-io/splitch/actions/workflows/deploy-shared-preview.yml/runs?branch=main&head_sha=${sha}&status=success&per_page=100&page=1`;
  routes[runsUrl] = {
    ok: true,
    body: JSON.stringify({
      workflow_runs: [{ conclusion: "success", head_sha: sha, id: 42 }],
    }),
  };
  routes["https://api.example.test/repos/zaks-io/splitch/actions/runs/42/jobs?per_page=100"] = {
    ok: true,
    body: JSON.stringify({
      jobs: [
        {
          steps: [
            {
              conclusion: completedDeploy ? "success" : "skipped",
              name: "Deploy shared preview",
            },
          ],
        },
      ],
    }),
  };
  return { ...routes, ...overrides };
}

function extractFreshnessScript() {
  const match = workflow.match(/id: freshness\n[\s\S]*?run: \|\n([\s\S]*?)\n\n {2}deploy:/);
  assert.ok(match, "freshness step script must exist");
  return match[1].replace(/^ {10}/gmu, "");
}

function runFreshnessStep({ dateStepSeconds = 0, eventName, routes }) {
  const dir = mkdtempSync(join(tmpdir(), "splitch-preview-freshness-"));
  try {
    const binDir = join(dir, "bin");
    mkdirSync(binDir, { recursive: true });
    const outputFile = join(dir, "github-output");
    const summaryFile = join(dir, "github-summary");
    const routesFile = join(dir, "routes.json");
    const clockFile = join(dir, "clock.txt");
    const scriptFile = join(dir, "freshness.sh");
    writeFileSync(outputFile, "");
    writeFileSync(summaryFile, "");
    writeFileSync(routesFile, JSON.stringify(routes));
    writeFileSync(clockFile, "1796114820");
    writeFileSync(scriptFile, extractFreshnessScript());

    const curlBin = join(binDir, "curl");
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
    chmodSync(curlBin, 0o755);

    if (dateStepSeconds > 0) {
      const dateBin = join(binDir, "date");
      writeFileSync(
        dateBin,
        `#!${process.execPath}
import { readFileSync, writeFileSync } from "node:fs";
const current = Number(readFileSync(process.env.FAKE_CLOCK_FILE, "utf8").trim());
writeFileSync(process.env.FAKE_CLOCK_FILE, String(current + ${dateStepSeconds}));
process.stdout.write(\`\${current}\\n\`);
`,
      );
      chmodSync(dateBin, 0o755);
    }

    const result = spawnSync("bash", [scriptFile], {
      encoding: "utf8",
      env: {
        ...process.env,
        FAKE_CLOCK_FILE: clockFile,
        FAKE_CURL_ROUTES: routesFile,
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
    const shouldDeploy = output.match(/^should_deploy=(true|false)$/mu)?.[1];
    return { shouldDeploy, status: result.status, stderr: result.stderr, stdout: result.stdout };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
