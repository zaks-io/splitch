import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type ModelElement, type ModelRelationship, type ModelSnapshot, within } from "./model";
import {
  diffFileHashes,
  type RecordedFileResult,
  type RecordedResultsStore,
  watchedFilesForTest,
} from "./test-status-store";
import type {
  FailingTestCase,
  NodeHealth,
  NodeTestCounts,
  NodeTestStatus,
  TestStatusSnapshot,
  TestStatusSummary,
} from "./test-status-types";
import type { TestMap } from "./tests-map";
import { repoRoot } from "./workspace";

const CONTAINER_KINDS = new Set(["worker", "webapp", "tool", "library", "system"]);
const EXECUTABLE_KINDS = new Set([
  "worker",
  "webapp",
  "tool",
  "library",
  "component",
  "durableObject",
]);
const SKIPPED_TAGS = new Set(["retained", "planned", "paused"]);

interface WorkspacePackageInfo {
  dir: string;
  name: string;
  hasExplicitVitestConfig: boolean;
}

function readPackageInfo(pkgDir: string): WorkspacePackageInfo | null {
  const manifestPath = join(pkgDir, "package.json");
  if (!existsSync(manifestPath)) return null;
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    name?: string;
    scripts?: Record<string, string>;
  };
  if (!manifest.name) return null;
  const testScript = manifest.scripts?.test ?? "";
  const hasExplicitVitestConfig =
    testScript.includes("--config vitest.config.ts") ||
    existsSync(join(pkgDir, "vitest.config.ts"));
  return { dir: pkgDir, name: manifest.name, hasExplicitVitestConfig };
}

export function workspacePackageForTestFile(
  relTestFile: string,
  rootDir = repoRoot,
): { pkg: WorkspacePackageInfo; relativeToPkg: string } | null {
  const match = /^(apps|packages)\/([^/]+)\/(.+)$/.exec(relTestFile);
  if (!match?.[1] || !match[2] || !match[3]) return null;
  const pkgDir = join(rootDir, match[1], match[2]);
  const pkg = readPackageInfo(pkgDir);
  if (!pkg) return null;
  return { pkg, relativeToPkg: match[3] };
}

function buildVerifyCommands(
  testFiles: readonly string[],
  pipeTests: readonly string[],
  rootDir = repoRoot,
): string[] {
  const grouped = new Map<string, { info: WorkspacePackageInfo; files: string[] }>();
  for (const file of testFiles) {
    const resolved = workspacePackageForTestFile(file, rootDir);
    if (!resolved) continue;
    const group = grouped.get(resolved.pkg.name) ?? { info: resolved.pkg, files: [] };
    group.files.push(resolved.relativeToPkg);
    grouped.set(resolved.pkg.name, group);
  }
  const commands: string[] = [];
  for (const [name, { info, files }] of [...grouped].sort(([a], [b]) => a.localeCompare(b))) {
    const paths = [...new Set(files)].sort().map((file) => `'${file.replaceAll("'", "'\\''")}'`);
    const configFlag = info.hasExplicitVitestConfig ? " --config vitest.config.ts" : "";
    commands.push(
      `pnpm --filter ${name} exec vitest run --maxWorkers=2${configFlag} ${paths.join(" ")}`,
    );
  }
  if (pipeTests.length > 0) commands.push("pnpm tinybird:local");
  return commands;
}

function isTestableElement(element: ModelElement, testMap: TestMap): boolean {
  if (testMap.byNode.has(element.fqn)) return true;
  const tags = element.tags ?? [];
  if (tags.some((tag) => SKIPPED_TAGS.has(tag) || tag === "generated")) return false;
  return EXECUTABLE_KINDS.has(element.kind);
}

function addAll(target: Set<string>, items: readonly string[]): void {
  for (const item of items) target.add(item);
}

function collectNodeTests(
  element: ModelElement,
  testMap: TestMap,
): { unitTests: string[]; integrationTests: string[]; pipeTests: string[] } {
  const unit = new Set<string>();
  const integration = new Set<string>();
  const pipe = new Set<string>();
  const includeChildren = CONTAINER_KINDS.has(element.kind);
  for (const [fqn, inv] of testMap.byNode) {
    if (fqn !== element.fqn && !(includeChildren && within(fqn, element.fqn))) continue;
    addAll(unit, inv.unitTests);
    addAll(integration, inv.integrationTests);
    addAll(pipe, inv.pipeTests);
  }
  return {
    unitTests: [...unit].sort(),
    integrationTests: [...integration].sort(),
    pipeTests: [...pipe].sort(),
  };
}

interface EvaluatedFile {
  state: "passing" | "failing" | "stale";
  reasons: string[];
  recorded: RecordedFileResult | null;
}

function evaluateSingleTestFile(
  file: string,
  isPipe: boolean,
  store: RecordedResultsStore,
  testMap: TestMap,
  rootDir: string,
): EvaluatedFile {
  const recorded = store.files[file] ?? null;
  if (!recorded) {
    const suffix = isPipe ? " (Tinybird pipe test)" : "";
    return {
      state: "stale",
      reasons: [`${file}${suffix} has no recorded test run`],
      recorded: null,
    };
  }
  const diffs = diffFileHashes(recorded.watchedHashes, watchedFilesForTest(file, testMap), rootDir);
  if (diffs.length > 0) {
    const prefix = recorded.status === "failed" ? "previously failed; " : "";
    return { state: "stale", reasons: diffs.map((reason) => `${prefix}${reason}`), recorded };
  }
  if (recorded.status !== "failed" && recorded.passed === 0) {
    return { state: "stale", reasons: [`${file} ran no assertions`], recorded };
  }
  return recorded.status === "failed"
    ? { state: "failing", reasons: [], recorded }
    : { state: "passing", reasons: [], recorded };
}

function nodeNeighbors(
  fqn: string,
  relationships: readonly ModelRelationship[],
): { upstreamDependents: string[]; downstreamDependencies: string[] } {
  const upstream = new Set<string>();
  const downstream = new Set<string>();
  for (const rel of relationships) {
    if (within(rel.target, fqn) && !within(rel.source, fqn)) upstream.add(rel.source);
    if (within(rel.source, fqn) && !within(rel.target, fqn)) downstream.add(rel.target);
  }
  return {
    upstreamDependents: [...upstream].sort(),
    downstreamDependencies: [...downstream].sort(),
  };
}

function aggregateCounts(evaluated: readonly EvaluatedFile[]): {
  counts: NodeTestCounts;
  staleReasons: string[];
  failingCases: FailingTestCase[];
  lastRunAt: string | null;
} {
  const counts: NodeTestCounts = {
    filesTotal: evaluated.length,
    filesRecorded: 0,
    filesPassing: 0,
    filesFailing: 0,
    filesStale: 0,
    testsPassed: 0,
    testsFailed: 0,
    testsSkipped: 0,
  };
  const reasons = new Set<string>();
  const failingCases: FailingTestCase[] = [];
  let lastRunAt: string | null = null;
  for (const item of evaluated) {
    if (item.state === "passing") counts.filesPassing += 1;
    else if (item.state === "failing") counts.filesFailing += 1;
    else counts.filesStale += 1;
    addAll(reasons, item.reasons);
    if (!item.recorded) continue;
    counts.filesRecorded += 1;
    counts.testsPassed += item.recorded.passed;
    counts.testsFailed += item.recorded.failed;
    counts.testsSkipped += item.recorded.skipped;
    failingCases.push(...item.recorded.failingCases);
    if (lastRunAt === null || item.recorded.recordedAt > lastRunAt) {
      lastRunAt = item.recorded.recordedAt;
    }
  }
  return { counts, staleReasons: [...reasons].sort(), failingCases, lastRunAt };
}

function deriveStatus(counts: NodeTestCounts): NodeTestStatus {
  if (counts.filesTotal === 0) return "untested";
  if (counts.filesFailing > 0) return "failing";
  if (counts.filesStale > 0) return "stale";
  return "passing";
}

function currentCommitSha(rootDir: string): string | null {
  try {
    return execFileSync("git", ["rev-parse", "--short=12", "HEAD"], {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

export function evaluateTestStatus(
  model: Pick<ModelSnapshot, "elements" | "relationships"> & {
    titles?: ReadonlyMap<string, string>;
  },
  testMap: TestMap,
  store: RecordedResultsStore,
  rootDir = repoRoot,
  now = new Date().toISOString(),
): TestStatusSnapshot {
  const nodes: Record<string, NodeHealth> = {};
  const summary: TestStatusSummary = { passing: 0, failing: 0, stale: 0, untested: 0, total: 0 };
  const elements = [...model.elements]
    .filter((element) => isTestableElement(element, testMap))
    .sort((left, right) => left.fqn.localeCompare(right.fqn));
  for (const element of elements) {
    const { unitTests, integrationTests, pipeTests } = collectNodeTests(element, testMap);
    const vitestFiles = [...new Set([...unitTests, ...integrationTests])].sort();
    const evaluated: EvaluatedFile[] = [
      ...vitestFiles.map((file) => evaluateSingleTestFile(file, false, store, testMap, rootDir)),
      ...pipeTests.map((file) => evaluateSingleTestFile(file, true, store, testMap, rootDir)),
    ];
    const { counts, staleReasons, failingCases, lastRunAt } = aggregateCounts(evaluated);
    const status = deriveStatus(counts);
    nodes[element.fqn] = {
      fqn: element.fqn,
      title: element.title ?? model.titles?.get(element.fqn) ?? element.fqn,
      kind: element.kind,
      status,
      staleReasons,
      unitTests,
      integrationTests,
      pipeTests,
      counts,
      failingCases,
      lastRunAt,
      verifyCommands: buildVerifyCommands(vitestFiles, pipeTests, rootDir),
      ...nodeNeighbors(element.fqn, model.relationships),
    };
    summary[status] += 1;
    summary.total += 1;
  }
  return { version: 1, generatedAt: now, commitSha: currentCommitSha(rootDir), summary, nodes };
}
