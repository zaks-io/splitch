import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { classifyProductionChanges } from "./lib/production-deploy-plan.mjs";

const FULL_SHA = /^[0-9a-f]{40}$/u;
const ZERO_SHA = "0".repeat(40);
// turbo.json is deliberately absent from the input sets below. It is part of
// Turbo's global hash, so any edit already misses every cache entry and
// re-executes the full graph on that run. `--affected` likewise treats
// root-config changes as affecting all packages. And the local validators
// (check-d1-*.mjs, check-tinybird-local.mjs) never invoke turbo, so a
// turbo.json edit cannot change what they prove.
//
// There is deliberately no forced-uncached mode here either (SPL-258's
// cache-policy guard is gone): every plan is cache-first, and the nightly
// forced verify is the sole staleness backstop.
const GLOBAL_VALIDATION_INPUTS = new Set([
  ".github/workflows/ci.yml",
  "scripts/plan-ci-verification.mjs",
]);
// The D1 validators shell out to `pnpm exec wrangler`, so a resolved-dependency
// or root script change can alter what they prove. The Tinybird validator uses
// the pinned setup-tinybird-cli action and only triggers on root package.json
// edits when `scripts["tinybird:local"]` itself changes (compared below), so
// unrelated root manifest or lockfile bumps skip the ~140s Tinybird spin-up.
const DEPENDENCY_GRAPH_INPUTS = new Set(["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]);
const TINYBIRD_INPUTS = new Set([
  ".github/actions/setup-tinybird-cli/action.yml",
  "apps/control-plane-api/test/app-audit-conclusion-fixture.ts",
  "apps/control-plane-api/test/app-audit-mutation-fixture.ts",
  "apps/control-plane-api/vitest.config.audit-integration.ts",
  "apps/control-plane-api/vitest.config.unit.ts",
  "apps/control-plane-api/vitest.d1-tests.ts",
  "scripts/check-tinybird-local.mjs",
  "scripts/lib/tinybird-analysis-activation-scope-proof.mjs",
  "scripts/lib/tinybird-analysis-scope-proof.mjs",
  "scripts/lib/tinybird-app-audit-proof.mjs",
  "scripts/lib/tinybird-copy-token-proof.mjs",
  "scripts/lib/tinybird-entity-delete-proof.mjs",
  "scripts/lib/tinybird-evaluation-usage-proof.mjs",
  "scripts/lib/tinybird-exposure-status-contract.mjs",
  "scripts/lib/tinybird-fixture-clock.mjs",
  "scripts/lib/tinybird-forward-query-cleanup-contract.mjs",
  "scripts/lib/tinybird-local-workspace.mjs",
  "scripts/lib/tinybird-numeric-fields-proof.mjs",
  "scripts/lib/tinybird-process.mjs",
  "scripts/lib/tinybird-run-attention-fixture.mjs",
  "scripts/lib/tinybird-run-attention-proof.mjs",
  "scripts/lib/tinybird-sticky-copy-clocks-proof.mjs",
  "scripts/load/evaluation-usage-report.mjs",
  "scripts/machine-lock.mjs",
  "scripts/vitest-test-manifest.ts",
  "tinybird.config.json",
]);

export function classifyCiChanges(paths) {
  const changedPaths = paths.map(normalizePath).filter(Boolean);
  const productionPlan = classifyProductionChanges(changedPaths);
  const globalValidationChanged = changedPaths.some((path) => GLOBAL_VALIDATION_INPUTS.has(path));
  const dependencyGraphChanged = changedPaths.some((path) => DEPENDENCY_GRAPH_INPUTS.has(path));

  return {
    d1:
      globalValidationChanged ||
      dependencyGraphChanged ||
      changedPaths.some(
        (path) =>
          path.startsWith("packages/db/") ||
          path === "scripts/check-d1-local.mjs" ||
          path === "scripts/check-d1-populated.mjs" ||
          path === "scripts/check-d1-populated-0048.mjs" ||
          path === "scripts/check-d1-populated-pat.mjs",
      ),
    productionVite: productionPlan.workerPackages.some(
      (name) => name === "@splitch/control-panel" || name === "@splitch/marketing",
    ),
    tinybird:
      globalValidationChanged ||
      changedPaths.some(
        (path) =>
          path.startsWith("infra/tinybird/") ||
          path.startsWith("apps/control-plane-api/test/audit-tinybird") ||
          TINYBIRD_INPUTS.has(path),
      ),
  };
}

export function createCiVerificationPlan({
  afterSha,
  baseSha,
  beforeSha,
  eventName,
  headSha,
  runGit = defaultRunGit,
}) {
  const range = resolveRange({
    afterSha,
    baseSha,
    beforeSha,
    eventName,
    headSha,
    runGit,
  });
  if (!range.ok) return fullPlan(range.reason);

  const diff = runGit(["diff", "--name-only", range.baseSha, range.headSha]);
  if (!diff.ok) {
    return fullPlan(
      `could not diff ${range.baseSha}..${range.headSha}: ${diff.stderr || "unknown git error"}`,
    );
  }

  const changedPaths = diff.stdout.split(/\r?\n/u).map(normalizePath).filter(Boolean);
  const classified = classifyCiChanges(changedPaths);
  const tinybird =
    classified.tinybird ||
    (changedPaths.includes("package.json") &&
      didTinybirdScriptChange({ baseSha: range.baseSha, headSha: range.headSha, runGit }));
  return {
    ...classified,
    tinybird,
    baseSha: range.baseSha,
    changedPaths,
    headSha: range.headSha,
    reason: `resolved ${eventName} comparison`,
    useAffected: true,
  };
}

function didTinybirdScriptChange({ baseSha, headSha, runGit }) {
  const baseScript = readTinybirdScript(baseSha, runGit);
  const headScript = readTinybirdScript(headSha, runGit);
  if (!baseScript.ok || !headScript.ok) return true;
  return baseScript.value !== headScript.value;
}

function readTinybirdScript(sha, runGit) {
  const show = runGit(["show", `${sha}:package.json`]);
  if (!show.ok) return { ok: false, value: undefined };
  try {
    const manifest = JSON.parse(show.stdout);
    const value = manifest?.scripts?.["tinybird:local"];
    return { ok: true, value: typeof value === "string" ? value : undefined };
  } catch {
    return { ok: false, value: undefined };
  }
}

function resolveRange({ afterSha, baseSha, beforeSha, eventName, headSha, runGit }) {
  if (eventName === "pull_request") {
    if (!isSha(baseSha) || !isSha(headSha)) {
      return failedRange("pull_request base/head SHA unavailable");
    }
    const mergeBase = runGit(["merge-base", baseSha, headSha]);
    if (!mergeBase.ok || !isSha(mergeBase.stdout)) {
      return failedRange(
        `could not resolve the pull_request merge base: ${mergeBase.stderr || "no merge base"}`,
      );
    }
    return { baseSha: mergeBase.stdout, headSha, ok: true };
  }

  if (eventName === "push") {
    if (!isSha(beforeSha) || beforeSha === ZERO_SHA || !isSha(afterSha)) {
      return failedRange("push before/after SHA unavailable");
    }
    return { baseSha: beforeSha, headSha: afterSha, ok: true };
  }

  return failedRange(`event ${eventName || "unknown"} has no trustworthy comparison`);
}

// Unresolvable ranges fail closed to the FULL task graph, but stay cache-first:
// the graph is complete either way, and the nightly forced run is the sole
// owner of cache-staleness proof. Forcing here only re-bills for work whose
// hashes have not changed.
function fullPlan(reason) {
  return {
    baseSha: undefined,
    changedPaths: [],
    d1: true,
    headSha: undefined,
    productionVite: true,
    reason,
    tinybird: true,
    useAffected: false,
  };
}

function failedRange(reason) {
  return { ok: false, reason };
}

function isSha(value) {
  return FULL_SHA.test(value ?? "");
}

function normalizePath(path) {
  return path
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\/+/u, "");
}

function defaultRunGit(args) {
  const result = spawnSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    ok: result.status === 0,
    stderr: result.stderr.trim(),
    stdout: result.stdout.trim(),
  };
}

function writePlan(plan) {
  const outputPath = process.env.GITHUB_OUTPUT;
  const envPath = process.env.GITHUB_ENV;
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;

  if (outputPath) {
    const outputs = {
      d1: plan.d1,
      production_vite: plan.productionVite,
      tinybird: plan.tinybird,
      use_affected: plan.useAffected,
    };
    for (const [name, value] of Object.entries(outputs)) {
      appendFileSync(outputPath, `${name}=${value}\n`);
    }
  }

  if (envPath && plan.useAffected) {
    appendFileSync(envPath, `TURBO_SCM_BASE=${plan.baseSha}\n`);
    appendFileSync(envPath, `TURBO_SCM_HEAD=${plan.headSha}\n`);
  }

  if (summaryPath) {
    appendFileSync(
      summaryPath,
      [
        "## CI verification plan",
        "",
        `- Mode: \`${plan.useAffected ? "affected" : "full"}\``,
        `- Changed paths: \`${plan.changedPaths.length}\``,
        `- Tinybird validation: \`${plan.tinybird}\``,
        `- D1 validation: \`${plan.d1}\``,
        `- Production Vite affected: \`${plan.productionVite}\``,
        `- Reason: ${singleLine(plan.reason)}`,
        "",
      ].join("\n"),
    );
  }

  const level = plan.useAffected ? "notice" : "warning";
  console.log(`::${level} title=CI verification plan::${singleLine(plan.reason)}`);
  console.log(JSON.stringify(plan, null, 2));
}

function singleLine(value) {
  return String(value).replace(/[\r\n]+/gu, " ");
}

function main() {
  const plan = createCiVerificationPlan({
    afterSha: process.env.PUSH_AFTER_SHA,
    baseSha: process.env.PR_BASE_SHA,
    beforeSha: process.env.PUSH_BEFORE_SHA,
    eventName: process.env.GITHUB_EVENT_NAME,
    headSha: process.env.PR_HEAD_SHA,
  });
  writePlan(plan);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main();
