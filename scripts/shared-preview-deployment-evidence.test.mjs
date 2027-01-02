import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createFleetEvidence,
  resolveDeployedCommitSha,
  verifyHealthObservation,
} from "./lib/shared-preview-deployment-evidence.mjs";

const sha = "a".repeat(40);
const staleSha = "b".repeat(40);
const TOKEN_ID = `pat_${"c".repeat(32)}`;
const PANEL_SUCCESS = {
  SPLITCH_PANEL_BROWSER_OUTCOME: "success",
  SPLITCH_PANEL_SEED_OUTCOME: "success",
  SPLITCH_PANEL_SMOKE_OUTCOME: "success",
};
const routes = [route("Auth", "splitch-auth-api"), route("MCP", "splitch-mcp-server")];

test("accepts one exact deployed commit across the exercised Worker fleet", () => {
  const evidence = createFleetEvidence({
    expectedCommitSha: sha,
    expectedPlatformTarget: "shared-preview",
    observations: routes.map((route) => ({ body: health(route.service, sha), route })),
  });
  assert.equal(evidence.deployedCommitSha, sha);
  assert.deepEqual(evidence.routes, routes);
});

test("fails loud for a mixed or stale Worker fleet", () => {
  assert.throws(
    () =>
      createFleetEvidence({
        expectedCommitSha: sha,
        expectedPlatformTarget: "shared-preview",
        observations: [
          { body: health(routes[0].service, sha), route: routes[0] },
          { body: health(routes[1].service, staleSha), route: routes[1] },
        ],
      }),
    /MCP reported deployed commit/,
  );
});

test("a checked-out workflow ref cannot substitute for deployed revision evidence", () => {
  assert.throws(
    () =>
      verifyHealthObservation({
        body: { ok: true, platformTarget: "shared-preview", service: routes[0].service },
        expectedCommitSha: sha,
        expectedPlatformTarget: "shared-preview",
        route: routes[0],
      }),
    /reported deployed commit undefined/,
  );
});

test("resolves the current deployed SHA only from valid shared-preview health metadata", () => {
  assert.equal(
    resolveDeployedCommitSha({
      body: health(routes[0].service, sha),
      expectedPlatformTarget: "shared-preview",
      route: routes[0],
    }),
    sha,
  );
  assert.throws(
    () =>
      resolveDeployedCommitSha({
        body: health(routes[0].service, "not-a-sha"),
        expectedPlatformTarget: "shared-preview",
        route: routes[0],
      }),
    /deployed commit SHA must be a full lowercase commit SHA/,
  );
});

test("smoke and reset summaries retain the independently verified deployed SHA", () => {
  const { evidencePath } = evidenceFixture();

  const smoke = summary("smoke", evidencePath, sha);
  assert.equal(smoke.status, 0, smoke.stderr);
  assert.match(smoke.stdout, new RegExp(String.raw`Deployed commit SHA: \`${sha}\``));
  assert.match(smoke.stdout, /Seed outcome: `success`/);
  assert.match(smoke.stdout, /Dark-launch outcome: `success`/);
  assert.match(smoke.stdout, /Safe-delivery outcome: `success`/);
  assert.match(smoke.stdout, /Failure artifact outcome: `skipped`/);
  assert.match(smoke.stdout, /Tinybird Branch/);
  assert.match(smoke.stdout, /Applied D1 migrations/);

  const reset = summary("reset", evidencePath, staleSha);
  assert.equal(reset.status, 0, reset.stderr);
  assert.match(reset.stdout, new RegExp(String.raw`Workflow ref: \`${staleSha}\``));
  assert.match(reset.stdout, new RegExp(String.raw`Deployed commit SHA: \`${sha}\``));
});

test("the summary names every phase that failed or did not run", () => {
  const { directory, evidencePath } = evidenceFixture();
  const complete = summary("smoke", evidencePath, sha, PANEL_SUCCESS);
  assert.match(complete.stdout, /^## Shared preview smoke\n/);
  assert.doesNotMatch(complete.stdout, /did not run/);
  assert.match(complete.stdout, /Written straight to the preview database.*SPL-460.*SPL-201/);

  const skipped = summary("smoke", evidencePath, sha, {
    ...PANEL_SUCCESS,
    SPLITCH_PANEL_SMOKE_OUTCOME: "skipped",
  });
  assert.match(skipped.stdout, /^## Shared preview smoke incomplete\n/);
  assert.match(skipped.stdout, /Phases that did not run: Panel golden path\./);
  assert.match(skipped.stderr, /::warning .*Did not run: Panel golden path/);

  const failed = summary("smoke", join(directory, "evidence.json"), sha, {
    SPLITCH_DARK_LAUNCH_OUTCOME: "failure",
  });
  assert.match(failed.stdout, /^## Shared preview smoke failed\n/);
  assert.match(failed.stdout, /Failed phases: Dark-launch\./);
  assert.match(
    failed.stdout,
    /did not run: Panel browser install, Panel login seed, Panel golden path\./,
  );
});

for (const [name, credential, expected] of [
  ["revoked", { status: "revoked", tokenId: TOKEN_ID }, /access token: revoked \(`pat_/],
  ["interrupted", { status: "revocation_pending", tokenId: TOKEN_ID }, /cleanup unproven.*pat_/],
  ["failed to revoke", { status: "revocation_failed", tokenId: TOKEN_ID }, /not revoked.*pat_/],
  [
    "unconfirmed",
    { status: "mint_requested", name: "dark-launch-42" },
    /cleanup unproven.*no token id.*`dark-launch-42`/,
  ],
  ["unreported after a pass", undefined, /cleanup unproven.*left no token report/],
]) {
  test(`the summary reports a token that is ${name}, and never as an OAuth pass`, () => {
    const { directory, evidencePath } = evidenceFixture();
    if (credential) {
      writeFileSync(join(directory, "dark-launch-credential.json"), JSON.stringify(credential));
    }
    const { stdout } = summary("smoke", evidencePath, sha);
    assert.match(stdout, expected);
    assert.match(
      stdout,
      /OAuth onboarding: \*\*not run, proof pending\*\*: shared preview advertises/,
    );
  });
}

test("the summary accepts an OAuth pass only for the deployed commit", () => {
  const { directory, evidencePath } = evidenceFixture();
  const write = (report) =>
    writeFileSync(join(directory, "oauth-onboarding.json"), JSON.stringify(report));
  const passed = {
    kind: "oauth_authorization_code",
    status: "passed",
    issuer: "https://sign-in.example",
    resource: "https://mcp.example/mcp",
    deployedCommitSha: sha,
  };
  write(passed);
  assert.match(
    summary("smoke", evidencePath, sha).stdout,
    /OAuth onboarding: passed for `https:\/\/mcp\.example\/mcp`/,
  );

  // A rejected proof fails the step, but the phases and the token's cleanup still show.
  writeFileSync(
    join(directory, "dark-launch-credential.json"),
    JSON.stringify({ status: "revocation_failed", tokenId: TOKEN_ID }),
  );
  for (const [change, reason] of [
    [{ deployedCommitSha: staleSha }, /belongs to another deployed commit/],
    [{ kind: "personal_access_token" }, /unknown status or proof kind/],
  ]) {
    write({ ...passed, ...change });
    const rejected = summary("smoke", evidencePath, sha);
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, reason);
    assert.match(rejected.stdout, /OAuth onboarding: \*\*report rejected, proof missing\*\*/);
    assert.match(rejected.stdout, /Dark-launch outcome: `success`/);
    assert.match(rejected.stdout, /access token: \*\*not revoked\*\*/);
  }
});

test("the summary says no token was requested when dark-launch failed without a report", () => {
  const { stdout } = summary("smoke", evidenceFixture().evidencePath, sha, {
    SPLITCH_DARK_LAUNCH_OUTCOME: "failure",
  });
  assert.match(stdout, /access token: none requested/);
});

function evidenceFixture() {
  const directory = mkdtempSync(join(tmpdir(), "splitch-shared-preview-evidence-"));
  const evidencePath = join(directory, "evidence.json");
  writeFileSync(
    evidencePath,
    JSON.stringify({ deployedCommitSha: sha, platformTarget: "shared-preview", routes }),
  );
  return { directory, evidencePath };
}

function summary(mode, evidencePath, workflowRef, outcomes = {}) {
  return spawnSync(process.execPath, ["scripts/render-shared-preview-summary.mjs", mode], {
    cwd: new URL("..", import.meta.url),
    encoding: "utf8",
    env: {
      ...process.env,
      SPLITCH_CLEANUP_OUTCOME: "success",
      SPLITCH_DARK_LAUNCH_OUTCOME: "success",
      SPLITCH_SAFE_DELIVERY_OUTCOME: "success",
      SPLITCH_ARTIFACT_OUTCOME: "skipped",
      SPLITCH_RESET_OUTCOME: "success",
      SPLITCH_SEED_OUTCOME: "success",
      SPLITCH_SMOKE_EVIDENCE_FILE: evidencePath,
      SPLITCH_SMOKE_OUTCOME: "success",
      SPLITCH_WORKFLOW_REF: workflowRef,
      ...outcomes,
    },
  });
}

function route(surface, service) {
  return { surface, service, url: `https://${service}.example.test/health` };
}

function health(service, deployedCommitSha) {
  return { ok: true, platformTarget: "shared-preview", service, deployedCommitSha };
}
