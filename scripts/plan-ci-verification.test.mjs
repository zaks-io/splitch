import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, posix } from "node:path";
import test from "node:test";
import { classifyCiChanges, createCiVerificationPlan } from "./plan-ci-verification.mjs";

const baseSha = "a".repeat(40);
const headSha = "b".repeat(40);
const mergeBaseSha = "c".repeat(40);

test("pull requests use the exact merge base and head for affected verification", () => {
  const calls = [];
  const plan = createCiVerificationPlan({
    baseSha,
    eventName: "pull_request",
    headSha,
    runGit(args) {
      calls.push(args);
      if (args[0] === "merge-base") return ok(mergeBaseSha);
      return ok("docs/vision.md\nCONTEXT.md\n");
    },
  });

  assert.deepEqual(calls, [
    ["merge-base", baseSha, headSha],
    ["diff", "--name-only", mergeBaseSha, headSha],
  ]);
  assert.equal(plan.baseSha, mergeBaseSha);
  assert.equal(plan.headSha, headSha);
  assert.equal(plan.useAffected, true);
  assert.equal(plan.productionVite, false);
});

test("main pushes compare the exact before and after commits", () => {
  const calls = [];
  const plan = createCiVerificationPlan({
    afterSha: headSha,
    beforeSha: baseSha,
    eventName: "push",
    runGit(args) {
      calls.push(args);
      return ok("packages/sdk/src/index.ts\n");
    },
  });

  assert.deepEqual(calls, [["diff", "--name-only", baseSha, headSha]]);
  assert.equal(plan.useAffected, true);
  assert.equal(plan.productionVite, true);
});

test("missing or unresolvable comparisons fail closed to the full cache-first graph", () => {
  const missing = createCiVerificationPlan({ eventName: "workflow_dispatch" });
  assert.equal(missing.useAffected, false);
  assert.equal(missing.tinybird, true);
  assert.equal(missing.d1, true);

  const unresolved = createCiVerificationPlan({
    baseSha,
    eventName: "pull_request",
    headSha,
    runGit: () => ({ ok: false, stderr: "no merge base", stdout: "" }),
  });
  assert.equal(unresolved.useAffected, false);
  assert.match(unresolved.reason, /no merge base/u);
});

test("no change forces an uncached run: the nightly backstop owns staleness proof", () => {
  // SPL-258's cache-policy guard forced a full uncached run on every push of
  // any PR touching ci.yml or the planner, including its own merge commit.
  // That billed the whole suite repeatedly to prove what nightly-verify
  // already proves within 24h, so it was dropped.
  for (const path of [
    ".github/workflows/ci.yml",
    ".github/workflows/nightly-verify.yml",
    "scripts/check-turbo-remote-cache-env.mjs",
    "scripts/plan-ci-verification.mjs",
    "turbo.json",
  ]) {
    const plan = createCiVerificationPlan({
      afterSha: headSha,
      beforeSha: baseSha,
      eventName: "push",
      runGit: () => ok(`${path}\n`),
    });
    assert.equal(plan.useAffected, true, `${path} must stay cache-first`);
    assert.equal("forceFull" in plan, false);
  }
});

test("turbo.json changes stay affected and trigger no validators", () => {
  // turbo.json is part of Turbo's global hash, so an edit already misses every
  // cache entry and re-executes the full graph. The validators never invoke
  // turbo, so it must not trigger them either.
  const plan = createCiVerificationPlan({
    afterSha: headSha,
    beforeSha: baseSha,
    eventName: "push",
    runGit: () => ok("turbo.json\n"),
  });

  assert.equal(plan.useAffected, true);
  assert.equal(plan.tinybird, false);
  assert.equal(plan.d1, false);
});

test("Tinybird, D1, and production Vite inputs are classified independently", () => {
  assert.deepEqual(classifyCiChanges(["infra/tinybird/pipes/example.pipe"]), {
    d1: false,
    dependencyGraph: false,
    deployDryRun: false,
    productionVite: false,
    sdkConsumerFixtures: false,
    tinybird: true,
  });
  assert.deepEqual(classifyCiChanges(["packages/db/migrations/0017_example.sql"]), {
    d1: true,
    dependencyGraph: false,
    deployDryRun: false,
    productionVite: false,
    sdkConsumerFixtures: false,
    tinybird: false,
  });
  assert.equal(classifyCiChanges(["packages/ui/src/button.tsx"]).productionVite, true);
});

test("the populated PAT migration validator triggers D1 verification", () => {
  assert.equal(classifyCiChanges(["scripts/check-d1-populated-pat.mjs"]).d1, true);
});

test("dependency manifests and lockfile bumps run full verification and deployable dry-runs", () => {
  for (const depPath of [
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "apps/analysis-api/package.json",
    "packages/sdk/package.json",
    "examples/convex/package.json",
  ]) {
    const plan = createCiVerificationPlan({
      baseSha,
      eventName: "pull_request",
      headSha,
      runGit(args) {
        if (args[0] === "merge-base") return ok(mergeBaseSha);
        if (args[0] === "diff") return ok(`${depPath}\n`);
        return ok(
          JSON.stringify({
            scripts: { "tinybird:local": "node scripts/check-tinybird-local.mjs" },
          }),
        );
      },
    });
    assert.equal(plan.useAffected, false, `${depPath} must run the full task graph`);
    assert.equal(plan.d1, true, `${depPath} must revalidate D1`);
    assert.equal(plan.deployDryRun, true, `${depPath} must run deployable dry-run bundles`);
    assert.equal(plan.tinybird, false, `${depPath} must not revalidate Tinybird by path alone`);
  }
});

test("SDK consumer fixture, smoke script, SDK manifest, and lockfile changes trigger SDK consumer smoke verification", () => {
  for (const smokePath of [
    "fixtures/convex-sdk-consumer/package.json",
    "fixtures/ssr-sdk-consumer/package.json",
    "packages/sdk/scripts/convex-consumer-smoke.mjs",
    "packages/sdk/package.json",
    "pnpm-lock.yaml",
  ]) {
    const plan = classifyCiChanges([smokePath]);
    assert.equal(plan.sdkConsumerFixtures, true, `${smokePath} must run SDK consumer smoke`);
  }

  for (const nonSmokePath of ["docs/vision.md", "apps/analysis-api/package.json"]) {
    const plan = classifyCiChanges([nonSmokePath]);
    assert.equal(
      plan.sdkConsumerFixtures,
      false,
      `${nonSmokePath} should not trigger SDK consumer smoke`,
    );
  }
});

test("ci.yml reruns Verify on pull_request edited without a job-level filter", () => {
  const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
  const prBlock = workflow.match(/^\s{2}pull_request:\n(?:\s{4}.*\n)+/mu)?.[0] ?? "";
  const typesMatch = prBlock.match(/^\s{4}types:\s*\[([^\]]+)\]/mu);
  assert.ok(typesMatch, "ci.yml must declare pull_request.types");
  const prTypes = typesMatch[1].split(",").map((entry) => entry.trim());
  assert.ok(prTypes.includes("edited"), "ci.yml pull_request.types must include edited");

  const verifyHeader = workflow.match(/^\s{2}verify:\n([\s\S]*?)^\s{4}steps:/mu)?.[1] ?? "";
  assert.ok(verifyHeader.length > 0, "ci.yml must define the verify job");
  assert.equal(
    /^\s{4}if:/mu.test(verifyHeader),
    false,
    "ci.yml verify job must not use a job-level if filter",
  );
});

test("editing scripts['tinybird:local'] in package.json triggers Tinybird while unrelated edits do not", () => {
  const unchanged = createCiVerificationPlan({
    afterSha: headSha,
    beforeSha: baseSha,
    eventName: "push",
    runGit(args) {
      if (args[0] === "diff") return ok("package.json\n");
      return ok(
        JSON.stringify({ scripts: { "tinybird:local": "node scripts/check-tinybird-local.mjs" } }),
      );
    },
  });
  assert.equal(unchanged.d1, true);
  assert.equal(unchanged.tinybird, false);

  const changed = createCiVerificationPlan({
    afterSha: headSha,
    beforeSha: baseSha,
    eventName: "push",
    runGit(args) {
      if (args[0] === "diff") return ok("package.json\n");
      if (args[1] === `${baseSha}:package.json`) {
        return ok(
          JSON.stringify({
            scripts: { "tinybird:local": "node scripts/check-tinybird-local.mjs" },
          }),
        );
      }
      return ok(
        JSON.stringify({
          scripts: { "tinybird:local": "node scripts/check-tinybird-local.mjs --strict" },
        }),
      );
    },
  });
  assert.equal(changed.d1, true);
  assert.equal(changed.tinybird, true);

  const unreadable = createCiVerificationPlan({
    afterSha: headSha,
    beforeSha: baseSha,
    eventName: "push",
    runGit(args) {
      if (args[0] === "diff") return ok("package.json\n");
      return { ok: false, stderr: "missing blob", stdout: "" };
    },
  });
  assert.equal(unreadable.tinybird, true);
});

test("every file in the Tinybird validator import tree and audit integration proof triggers it", () => {
  const discovered = collectLocalImports("scripts/check-tinybird-local.mjs");
  const expected = new Set([
    ".github/actions/setup-tinybird-cli/action.yml",
    "apps/control-plane-api/test/app-audit-conclusion-fixture.ts",
    "apps/control-plane-api/test/app-audit-mutation-fixture.ts",
    "apps/control-plane-api/test/audit-tinybird-conclusion-proof.ts",
    "apps/control-plane-api/test/audit-tinybird-delivery-proof.ts",
    "apps/control-plane-api/test/audit-tinybird-fixture.ts",
    "apps/control-plane-api/test/audit-tinybird.integration.ts",
    "apps/control-plane-api/vitest.config.audit-integration.ts",
    "apps/control-plane-api/vitest.config.unit.ts",
    "apps/control-plane-api/vitest.d1-tests.ts",
    "scripts/vitest-test-manifest.ts",
    "tinybird.config.json",
    ...discovered,
  ]);
  assert.ok(discovered.has("scripts/lib/tinybird-analysis-activation-scope-proof.mjs"));
  assert.ok(discovered.has("scripts/lib/tinybird-fixture-clock.mjs"));
  assert.ok(discovered.has("scripts/lib/tinybird-sticky-copy-clocks-proof.mjs"));
  for (const helperPath of expected) {
    assert.equal(classifyCiChanges([helperPath]).tinybird, true, `${helperPath} must trigger`);
  }
});

function collectLocalImports(entryPath, seen = new Set()) {
  if (seen.has(entryPath)) return seen;
  seen.add(entryPath);
  const source = readFileSync(entryPath, "utf8");
  for (const match of source.matchAll(/from\s+["'](\.[^"']+)["']/gu)) {
    const resolved = posix.normalize(posix.join(dirname(entryPath), match[1]));
    collectLocalImports(resolved, seen);
  }
  return seen;
}

function ok(stdout) {
  return { ok: true, stderr: "", stdout };
}
