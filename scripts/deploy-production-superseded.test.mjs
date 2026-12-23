import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createProductionDeployPlan } from "./plan-production-deploy.mjs";

const deployedBaseSha = "1".repeat(40);
const supersededRuntimeSha = "2".repeat(40);
const fixtureOnlyHeadSha = "3".repeat(40);

test("a superseded runtime commit followed by a fixture-only commit still deploys the runtime change", async () => {
  const responses = new Map([
    [
      "https://api.github.test/repos/zaks-io/splitch/deployments?environment=production&per_page=20",
      [
        { id: 20, sha: supersededRuntimeSha },
        { id: 10, sha: deployedBaseSha },
      ],
    ],
    [
      "https://api.github.test/repos/zaks-io/splitch/deployments/20/statuses?per_page=1",
      [{ state: "failure" }],
    ],
    [
      "https://api.github.test/repos/zaks-io/splitch/deployments/10/statuses?per_page=1",
      [{ state: "success" }],
    ],
  ]);
  const calls = [];
  const plan = await createProductionDeployPlan({
    apiUrl: "https://api.github.test",
    fetchImpl: async (url) => ({
      json: async () => responses.get(url),
      ok: responses.has(url),
      status: responses.has(url) ? 200 : 404,
    }),
    headSha: fixtureOnlyHeadSha,
    repository: "zaks-io/splitch",
    runGit(args) {
      calls.push(args);
      if (args[0] === "merge-base") return { ok: true, stderr: "", stdout: "" };
      return {
        ok: true,
        stderr: "",
        stdout: "apps/evaluation-api/src/index.ts\nfixtures/convex-sdk-consumer/package.json\n",
      };
    },
    token: "test-token",
  });

  assert.equal(plan.baseSha, deployedBaseSha);
  assert.equal(plan.headSha, fixtureOnlyHeadSha);
  assert.deepEqual(calls, [
    ["merge-base", "--is-ancestor", deployedBaseSha, fixtureOnlyHeadSha],
    ["diff", "--no-renames", "--name-only", `${deployedBaseSha}...${fixtureOnlyHeadSha}`],
  ]);
  assert.equal(plan.shouldDeploy, true);
  assert.equal(plan.workers, true);
  assert.deepEqual(plan.workerPackages, ["@splitch/evaluation-api"]);
  assert.equal(plan.tinybird, false);
  assert.equal(plan.d1, false);
});

test("moving a production file into an exempt folder still triggers a deploy via --no-renames", async () => {
  const repoDir = mkdtempSync(join(tmpdir(), "splitch-deploy-rename-"));
  try {
    const git = (args) =>
      execFileSync("git", args, {
        cwd: repoDir,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_AUTHOR_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
        },
      }).trim();

    git(["init", "-q"]);
    mkdirSync(join(repoDir, "apps/evaluation-api/src"), { recursive: true });
    mkdirSync(join(repoDir, "fixtures"), { recursive: true });
    writeFileSync(
      join(repoDir, "apps/evaluation-api/src/index.ts"),
      "export const handler = () => 'ok';\n",
    );
    git(["add", "."]);
    git(["commit", "-q", "-m", "base"]);
    const baseSha = git(["rev-parse", "HEAD"]);

    git(["mv", "apps/evaluation-api/src/index.ts", "fixtures/moved-index.ts"]);
    git(["commit", "-q", "-m", "move into fixtures"]);
    const headSha = git(["rev-parse", "HEAD"]);

    const plan = await createProductionDeployPlan({
      baseSha,
      headSha,
      runGit(args) {
        const result = spawnSync("git", args, {
          cwd: repoDir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
        return {
          ok: result.status === 0,
          stderr: result.stderr.trim(),
          stdout: result.stdout.trim(),
        };
      },
    });

    assert.ok(plan.changedPaths.includes("apps/evaluation-api/src/index.ts"));
    assert.ok(plan.changedPaths.includes("fixtures/moved-index.ts"));
    assert.equal(plan.shouldDeploy, true);
    assert.equal(plan.workers, true);
    assert.deepEqual(plan.workerPackages, ["@splitch/evaluation-api"]);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("deploy-production.yml fails the deploy job on superseded pushes so GitHub never records a false success", () => {
  const workflow = readFileSync(".github/workflows/deploy-production.yml", "utf8");
  const revalidateStart = workflow.indexOf(
    "- name: Revalidate current release after production gate",
  );
  assert.notEqual(revalidateStart, -1, "Revalidate step must exist");
  const nextStepStart = workflow.indexOf(
    "- name: Verify Assignment snapshot readiness",
    revalidateStart,
  );
  assert.notEqual(nextStepStart, -1, "Next step after Revalidate must exist");

  const revalidateBlock = workflow.slice(revalidateStart, nextStepStart);
  const pushBranchMatch = revalidateBlock.match(
    /if \[ "\$TRIGGER_EVENT" = "push" \]; then([\s\S]*?)^\s*fi$/mu,
  );
  assert.ok(pushBranchMatch, "Revalidate step must have a push superseded branch");

  const pushBranch = pushBranchMatch[1];
  assert.match(pushBranch, /::error::.*was not deployed/u);
  assert.doesNotMatch(pushBranch, /::notice::/u);
  assert.match(pushBranch, /\bexit 1\b/u);
  assert.doesNotMatch(pushBranch, /\bexit 0\b/u);

  const releaseJob = workflow.slice(workflow.indexOf("\n  release:\n"));
  assert.match(releaseJob, /^\s{4}needs:\s*deploy$/mu);
  assert.doesNotMatch(releaseJob, /^\s{4}if:.*(?:always|failure)\(\)/mu);
});
