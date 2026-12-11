import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { quoted } from "./c4";
import type { FailingTestCase, NodeHealth, TestStatusSnapshot } from "./test-status-types";
import type { TestMap } from "./tests-map";
import { architectureDir, repoRoot } from "./workspace";

export const DEFAULT_RESULTS_FILE = ".architecture/test-results.json";
export const DEFAULT_SNAPSHOT_FILE = ".architecture/test-status.json";
export const DEFAULT_MCP_OVERLAY_FILE = "model/test-status.local.c4";

export interface RecordedFileResult {
  file: string;
  status: "passed" | "failed" | "skipped";
  passed: number;
  failed: number;
  skipped: number;
  durationMs: number;
  recordedAt: string;
  /** A null digest means the checkout changed before the result could be imported. */
  watchedHashes: Record<string, string | null>;
  failingCases: FailingTestCase[];
}

export interface RecordedResultsStore {
  version: 1;
  files: Record<string, RecordedFileResult>;
}

interface VitestAssertionResult {
  fullName?: string;
  title?: string;
  status?: string;
  failureMessages?: string[];
}

interface VitestFileResult {
  name?: string;
  status?: string;
  message?: string;
  startTime?: number;
  endTime?: number;
  assertionResults?: VitestAssertionResult[];
}

export interface VitestJsonReport {
  success?: boolean;
  startTime?: number;
  testResults?: VitestFileResult[];
}

const MAX_FAILURE_MESSAGE_LENGTH = 400;

function repoRelative(rootDir: string, filePath: string): string {
  return relative(rootDir, resolve(rootDir, filePath)).replaceAll("\\", "/");
}

function hashFileContent(absPath: string): string | null {
  if (!existsSync(absPath)) return null;
  return createHash("sha256").update(readFileSync(absPath)).digest("hex");
}

export function watchedFilesForTest(testFile: string, testMap: TestMap): string[] {
  const watched = new Set<string>([testFile]);
  const attribution = testMap.byTestFile.get(testFile);
  if (!attribution) return [...watched];
  for (const imp of attribution.directImports) watched.add(imp);
  for (const node of attribution.nodes) {
    for (const owned of testMap.ownedSourceFiles.get(node) ?? []) watched.add(owned);
  }
  return [...watched].sort();
}

function captureFileHashes(
  relFiles: readonly string[],
  runStartedAt: number,
  rootDir = repoRoot,
): RecordedFileResult["watchedHashes"] {
  const hashes: RecordedFileResult["watchedHashes"] = {};
  for (const rel of relFiles) {
    const path = join(rootDir, rel);
    const digest = hashFileContent(path);
    hashes[rel] =
      digest !== null && Math.floor(statSync(path).mtimeMs) <= runStartedAt ? digest : null;
  }
  return hashes;
}

export function diffFileHashes(
  recorded: Readonly<RecordedFileResult["watchedHashes"]>,
  currentFiles: readonly string[],
  rootDir = repoRoot,
): string[] {
  const reasons: string[] = [];
  const allFiles = new Set([...Object.keys(recorded), ...currentFiles]);
  for (const rel of [...allFiles].sort()) {
    const prev = recorded[rel];
    const next = hashFileContent(join(rootDir, rel));
    if (prev === undefined && next !== null) {
      reasons.push(`${rel} added since last test run`);
    } else if (prev !== undefined && next === null) {
      reasons.push(`${rel} removed since last test run`);
    } else if (prev !== undefined && next !== null && prev !== next) {
      reasons.push(`${rel} modified since last test run`);
    }
  }
  return reasons;
}

function summarizeFailure(message: string): string {
  const compact = message.trim().replace(/\s+/g, " ");
  if (compact.length <= MAX_FAILURE_MESSAGE_LENGTH) return compact;
  return `${compact.slice(0, MAX_FAILURE_MESSAGE_LENGTH - 3)}...`;
}

function assertionFailures(file: string, suite: VitestFileResult): FailingTestCase[] {
  const cases: FailingTestCase[] = [];
  for (const assertion of suite.assertionResults ?? []) {
    if (assertion.status !== "failed") continue;
    const raw = (assertion.failureMessages ?? []).join(" | ");
    cases.push({
      file,
      name: assertion.fullName ?? assertion.title ?? "unnamed test",
      message: summarizeFailure(raw || "test failed"),
    });
  }
  if (cases.length === 0 && suite.status === "failed") {
    cases.push({
      file,
      name: "(suite execution error)",
      message: summarizeFailure(suite.message || "test suite failed before assertions"),
    });
  }
  return cases;
}

function countAssertions(suite: VitestFileResult): {
  passed: number;
  failed: number;
  skipped: number;
} {
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  for (const assertion of suite.assertionResults ?? []) {
    if (assertion.status === "passed") passed += 1;
    else if (assertion.status === "failed") failed += 1;
    else skipped += 1;
  }
  if (failed === 0 && suite.status === "failed") failed = 1;
  return { passed, failed, skipped };
}

function recordSuite(
  file: string,
  suite: VitestFileResult,
  reportStartedAt: number | undefined,
  testMap: TestMap,
  rootDir: string,
): RecordedFileResult {
  const runStartedAt = reportStartedAt ?? suite.startTime;
  if (runStartedAt === undefined || !Number.isFinite(runStartedAt)) {
    throw new Error(`Vitest report for ${file} has no valid run start time`);
  }
  const counts = countAssertions(suite);
  const start = suite.startTime ?? runStartedAt;
  const end = suite.endTime ?? start;
  return {
    file,
    status: counts.failed > 0 ? "failed" : counts.passed > 0 ? "passed" : "skipped",
    ...counts,
    durationMs: Math.max(0, Math.round(end - start)),
    recordedAt: new Date(runStartedAt).toISOString(),
    watchedHashes: captureFileHashes(watchedFilesForTest(file, testMap), runStartedAt, rootDir),
    failingCases: assertionFailures(file, suite),
  };
}

export function parseVitestReport(
  report: VitestJsonReport,
  testMap: TestMap,
  rootDir = repoRoot,
): RecordedFileResult[] {
  if (!Array.isArray(report.testResults))
    throw new Error("Vitest JSON report is missing a testResults array");
  const results: RecordedFileResult[] = [];
  for (const suite of report.testResults) {
    if (!suite.name) continue;
    const file = repoRelative(rootDir, suite.name);
    if (file.startsWith("..")) continue;
    results.push(recordSuite(file, suite, report.startTime, testMap, rootDir));
  }
  if (report.testResults.length > 0 && results.length === 0) {
    throw new Error("Vitest report contains no test files from this checkout");
  }
  return results;
}

export function emptyRecordedStore(): RecordedResultsStore {
  return { version: 1, files: {} };
}

export function readRecordedStore(
  path = join(repoRoot, DEFAULT_RESULTS_FILE),
): RecordedResultsStore {
  if (!existsSync(path)) return emptyRecordedStore();
  const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<RecordedResultsStore>;
  if (parsed.version !== 1 || !parsed.files || typeof parsed.files !== "object") {
    throw new Error(`${path}: unexpected recorded test results format`);
  }
  return { version: 1, files: { ...parsed.files } };
}

export function writeRecordedStore(
  store: RecordedResultsStore,
  path = join(repoRoot, DEFAULT_RESULTS_FILE),
): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(store, null, 2)}\n`);
}

export function mergeRecordedResults(
  store: RecordedResultsStore,
  incoming: readonly RecordedFileResult[],
): RecordedResultsStore {
  const files = { ...store.files };
  for (const result of incoming) {
    const previous = files[result.file];
    if (!previous || result.recordedAt >= previous.recordedAt) files[result.file] = result;
  }
  return { version: 1, files };
}

export function writeTestStatusSnapshot(
  snapshot: TestStatusSnapshot,
  path = join(repoRoot, DEFAULT_SNAPSHOT_FILE),
): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(snapshot, null, 2)}\n`);
}

function statusSummaryLine(node: NodeHealth): string {
  const { counts } = node;
  if (node.status === "untested") return "0 mapped test files";
  if (node.status === "passing") {
    return `${counts.testsPassed} passed across ${counts.filesPassing} file${counts.filesPassing === 1 ? "" : "s"}`;
  }
  if (node.status === "failing") {
    return `${counts.testsFailed} failed, ${counts.testsPassed} passed across ${counts.filesTotal} file${counts.filesTotal === 1 ? "" : "s"}`;
  }
  return `${counts.filesStale}/${counts.filesTotal} file${counts.filesTotal === 1 ? "" : "s"} stale or unrecorded`;
}

export function renderMcpOverlay(snapshot: TestStatusSnapshot): string {
  const blocks = Object.values(snapshot.nodes)
    .sort((left, right) => left.fqn.localeCompare(right.fqn))
    .flatMap((node) => {
      const fields = [
        `      testStatus ${quoted(node.status)}`,
        `      testSummary ${quoted(statusSummaryLine(node))}`,
      ];
      if (node.lastRunAt) fields.push(`      testLastRunAt ${quoted(node.lastRunAt)}`);
      if (node.staleReasons[0]) {
        fields.push(`      testStaleReason ${quoted(node.staleReasons[0])}`);
      }
      if (node.failingCases[0]) {
        fields.push(
          `      testFailure ${quoted(`${node.failingCases[0].name}: ${node.failingCases[0].message}`)}`,
        );
      }
      return [`  extend ${node.fqn} {`, "    metadata {", ...fields, "    }", "  }"];
    });
  return [
    "// Local test-status overlay for likec4 mcp and dev preview (gitignored).",
    `// Generated at ${snapshot.generatedAt}.`,
    "",
    "model {",
    ...blocks,
    "}",
    "",
  ].join("\n");
}

export function writeMcpOverlay(
  snapshot: TestStatusSnapshot,
  path = join(architectureDir, DEFAULT_MCP_OVERLAY_FILE),
): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, renderMcpOverlay(snapshot));
}

export function clearMcpOverlay(path = join(architectureDir, DEFAULT_MCP_OVERLAY_FILE)): boolean {
  if (!existsSync(path)) return false;
  rmSync(path, { force: true });
  return true;
}
