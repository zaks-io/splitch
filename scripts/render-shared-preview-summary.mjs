#!/usr/bin/env node
import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { requireFullCommitSha } from "./lib/shared-preview-deployment-evidence.mjs";
import { readProofStatus } from "./lib/shared-preview-proof-status.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
const mode = process.argv[2];
if (mode !== "reset" && mode !== "smoke") {
  fail("usage: render-shared-preview-summary.mjs <reset|smoke>");
}

try {
  const input = summaryInput(mode);
  for (const phase of failedPhases(input)) {
    console.error(
      `::error title=Shared preview smoke failed::${phase} failed; deployment outcome: ${input.deployOutcome}. See the job summary and smoke report.`,
    );
  }
  const notRun = phasesNotRun(input);
  if (notRun.length) {
    console.error(
      `::warning title=Shared preview smoke incomplete::Did not run: ${notRun.join(", ")}.`,
    );
  }
  process.stdout.write(renderSummary(input));
  for (const error of input.proofStatus.errors) {
    console.error(`::error title=Credential proof rejected::${error}`);
    process.exitCode = 1;
  }
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

export function renderSummary(input) {
  const failures = failedPhases(input);
  const notRun = phasesNotRun(input);
  const verdict = failures.length ? " failed" : notRun.length ? " incomplete" : "";
  const lines = [`## Shared preview ${input.mode}${verdict}`, ""];
  if (failures.length) lines.push(`Failed phases: ${failures.join(", ")}.`, "");
  if (notRun.length) lines.push(`Phases that did not run: ${notRun.join(", ")}.`, "");
  lines.push(`- Workflow ref: \`${input.ref}\``);
  if (input.mode === "smoke") {
    lines.push(`- Deployment outcome: \`${input.deployOutcome}\``);
  }
  if (input.mode === "reset") {
    lines.push(`- Reset outcome: \`${input.resetOutcome}\``);
    lines.push(`- Smoke outcome: \`${input.smokeOutcome}\``);
  } else {
    lines.push(`- Seed outcome: \`${input.seedOutcome}\``);
    lines.push(`- Smoke outcome: \`${input.smokeOutcome}\``);
    lines.push(`- Dark-launch outcome: \`${input.darkLaunchOutcome}\``);
    lines.push(`- Safe-delivery outcome: \`${input.safeDeliveryOutcome}\``);
    lines.push(`- Panel browser install outcome: \`${input.panelBrowserOutcome}\``);
    lines.push(`- Panel login seed outcome: \`${input.panelSeedOutcome}\``);
    lines.push(`- Panel golden path outcome: \`${input.panelSmokeOutcome}\``);
  }
  lines.push(`- Cleanup outcome: \`${input.cleanupOutcome}\``);
  if (input.mode === "smoke") {
    lines.push(`- Failure artifact outcome: \`${input.artifactOutcome}\``);
    lines.push("", "### Credential proofs", "", ...input.proofStatus.lines);
  }

  if (input.evidence) {
    lines.push(
      "",
      "### Verified smoke evidence",
      "",
      `- platformTarget: \`${input.evidence.platformTarget}\``,
      `- Deployed commit SHA: \`${input.evidence.deployedCommitSha}\``,
      `- Tinybird Branch: \`${input.tinybirdBranch}\``,
      "- Exercised health routes:",
      ...input.evidence.routes.map((route) => `  - ${route.surface}: ${route.url}`),
      "- Exercised functional routes: Auth discovery, device authorization, JWKS, client credentials, Control Plane reads, MCP tools/list, and MCP tools/call",
      ...(input.panelSmokeOutcome === "success"
        ? [
            "- Exercised Control Panel golden path: AuthKit login, Organization shell, App create, Flag create and edit, Experiment draft, Run Start, and Results",
            "- Written straight to the preview database, because the panel cannot do it yet: the Metric's Event Definition (SPL-460) and the Flag's available Variants (SPL-201)",
          ]
        : []),
      "- Applied D1 migrations:",
      ...input.migrations.map((migration) => `  - \`${migration}\``),
    );
  }
  return `${lines.join("\n")}\n`;
}

function smokePhases(input) {
  if (input.mode !== "smoke") return [];
  return [
    ["Seed", input.seedOutcome],
    ["API smoke", input.smokeOutcome],
    ["Dark-launch", input.darkLaunchOutcome],
    ["Safe-delivery", input.safeDeliveryOutcome],
    ["Panel browser install", input.panelBrowserOutcome],
    ["Panel login seed", input.panelSeedOutcome],
    ["Panel golden path", input.panelSmokeOutcome],
    ["Cleanup", input.cleanupOutcome],
    ["Failure artifact", input.artifactOutcome],
  ];
}

function failedPhases(input) {
  return smokePhases(input)
    .filter(([, outcome]) => outcome === "failure")
    .map(([phase]) => phase);
}

/** The failure artifact is left out because a clean run has nothing to upload. */
function phasesNotRun(input) {
  return smokePhases(input)
    .filter(([phase]) => phase !== "Failure artifact")
    .filter(([, outcome]) => outcome !== "success" && outcome !== "failure")
    .map(([phase]) => phase);
}

function summaryInput(summaryMode) {
  const ref = requireFullCommitSha(
    process.env.SPLITCH_WORKFLOW_REF ?? process.env.SPLITCH_DEPLOYED_COMMIT_SHA,
    "workflow ref",
  );
  const smokeOutcome = process.env.SPLITCH_SMOKE_OUTCOME ?? "unknown";
  const evidence = smokeOutcome === "success" ? readEvidence() : undefined;
  if (summaryMode === "smoke" && evidence && evidence.deployedCommitSha !== ref) {
    throw new Error(
      `deployed commit ${evidence.deployedCommitSha} differs from deploy workflow ref ${ref}`,
    );
  }
  const darkLaunchOutcome = stepOutcome("DARK_LAUNCH");
  return {
    mode: summaryMode,
    ref,
    deployOutcome: stepOutcome("DEPLOY"),
    resetOutcome: stepOutcome("RESET"),
    seedOutcome: stepOutcome("SEED"),
    smokeOutcome,
    darkLaunchOutcome,
    safeDeliveryOutcome: stepOutcome("SAFE_DELIVERY"),
    panelBrowserOutcome: stepOutcome("PANEL_BROWSER"),
    panelSeedOutcome: stepOutcome("PANEL_SEED"),
    panelSmokeOutcome: stepOutcome("PANEL_SMOKE"),
    cleanupOutcome: stepOutcome("CLEANUP"),
    artifactOutcome: stepOutcome("ARTIFACT"),
    evidence,
    proofStatus:
      summaryMode === "smoke"
        ? readProofStatus(dirname(evidencePath()), {
            darkLaunchOutcome,
            deployedCommitSha: evidence?.deployedCommitSha,
          })
        : { lines: [], errors: [] },
    tinybirdBranch: "shared_preview",
    migrations: migrationNames(),
  };
}

/** A step that never ran reports `unknown`, which is distinct from `success` in the summary. */
function stepOutcome(step) {
  return process.env[`SPLITCH_${step}_OUTCOME`] ?? "unknown";
}

function evidencePath() {
  return resolve(
    process.env.SPLITCH_SMOKE_EVIDENCE_FILE ??
      resolve(repoRoot, "test-results/shared-preview/deployment-evidence.json"),
  );
}

function readEvidence() {
  const evidence = JSON.parse(readFileSync(evidencePath(), "utf8"));
  requireFullCommitSha(evidence.deployedCommitSha, "verified deployed commit SHA");
  if (evidence.platformTarget !== "shared-preview") {
    throw new Error(`smoke evidence has platformTarget ${String(evidence.platformTarget)}`);
  }
  if (!Array.isArray(evidence.routes) || evidence.routes.length === 0) {
    throw new Error("smoke evidence contains no exercised routes");
  }
  return evidence;
}

function migrationNames() {
  const directory = resolve(repoRoot, "packages/db/migrations");
  return readdirSync(directory)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => basename(name));
}

function fail(message) {
  console.error(`shared-preview-summary: ${message}`);
  process.exit(1);
}
