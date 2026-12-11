import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadModel } from "./model";
import { evaluateTestStatus, workspacePackageForTestFile } from "./test-status";
import {
  formatNodeDetails,
  formatSummary,
  type ParsedCliArgs,
  parseCliArgs,
  usage,
} from "./test-status-cli-args";
import {
  clearMcpOverlay,
  DEFAULT_RESULTS_FILE,
  DEFAULT_SNAPSHOT_FILE,
  mergeRecordedResults,
  parseVitestReport,
  type RecordedFileResult,
  readRecordedStore,
  type VitestJsonReport,
  writeMcpOverlay,
  writeRecordedStore,
  writeTestStatusSnapshot,
} from "./test-status-store";
import type { NodeHealth, TestStatusSnapshot } from "./test-status-types";
import { buildTestMap, type TestMap } from "./tests-map";
import { architectureDir, repoRoot } from "./workspace";

function groupVitestTargets(
  testFiles: readonly string[],
  rootDir: string,
): Array<{ pkgName: string; hasExplicitVitestConfig: boolean; files: string[] }> {
  const grouped = new Map<
    string,
    { pkgName: string; hasExplicitVitestConfig: boolean; files: string[] }
  >();
  for (const file of testFiles) {
    const resolved = workspacePackageForTestFile(file, rootDir);
    if (!resolved) continue;
    const entry = grouped.get(resolved.pkg.name) ?? {
      pkgName: resolved.pkg.name,
      hasExplicitVitestConfig: resolved.pkg.hasExplicitVitestConfig,
      files: [],
    };
    entry.files.push(resolved.relativeToPkg);
    grouped.set(resolved.pkg.name, entry);
  }
  return [...grouped.values()]
    .map((entry) => ({ ...entry, files: [...new Set(entry.files)].sort() }))
    .sort((left, right) => left.pkgName.localeCompare(right.pkgName));
}

function readVitestOutput(
  outputPath: string,
  pkgName: string,
  exitCode: number | null,
  stderr: unknown,
): VitestJsonReport {
  if (!existsSync(outputPath)) {
    const detail = stderr ? String(stderr).trim() : "";
    throw new Error(
      `Vitest produced no JSON report for ${pkgName} (exit ${exitCode ?? "unknown"})${detail ? `: ${detail}` : ""}`,
    );
  }
  return JSON.parse(readFileSync(outputPath, "utf8")) as VitestJsonReport;
}

function ensureWorkspaceDependenciesBuilt(pkgName: string, rootDir: string, quiet: boolean): void {
  const build = spawnSync("pnpm", ["exec", "turbo", "run", "build", `--filter=${pkgName}^...`], {
    cwd: rootDir,
    stdio: quiet ? ["ignore", "pipe", "pipe"] : ["ignore", "inherit", "inherit"],
  });
  if (build.status !== 0) {
    const stderr = build.stderr ? String(build.stderr).trim() : "";
    throw new Error(
      `Failed to build workspace dependencies for ${pkgName}${stderr ? `: ${stderr}` : ""}`,
    );
  }
}

function runPackageVitest(
  pkgName: string,
  hasExplicitVitestConfig: boolean,
  files: readonly string[],
  testMap: TestMap,
  rootDir: string,
  quiet: boolean,
): { recorded: RecordedFileResult[]; exitCode: number } {
  ensureWorkspaceDependenciesBuilt(pkgName, rootDir, quiet);
  const tempDir = mkdtempSync(join(tmpdir(), "splitch-arch-vitest-"));
  const outputPath = join(tempDir, "report.json");
  try {
    const args = [
      "--filter",
      pkgName,
      "exec",
      "vitest",
      "run",
      ...(hasExplicitVitestConfig ? ["--config", "vitest.config.ts"] : []),
      "--reporter=json",
      `--outputFile=${outputPath}`,
      ...files,
    ];
    const result = spawnSync("pnpm", args, {
      cwd: rootDir,
      stdio: quiet ? ["ignore", "pipe", "pipe"] : ["ignore", "inherit", "inherit"],
      env: { ...process.env, VITEST_MAX_WORKERS: process.env.VITEST_MAX_WORKERS ?? "2" },
    });
    const report = readVitestOutput(outputPath, pkgName, result.status, result.stderr);
    return { recorded: parseVitestReport(report, testMap, rootDir), exitCode: result.status ?? 1 };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function collectVerificationNodes(
  snapshot: TestStatusSnapshot,
  fqn: string,
  withDependents: boolean,
): NodeHealth[] {
  const target = snapshot.nodes[fqn];
  if (!target) {
    throw new Error(`Unknown architecture node "${fqn}". Run \`pnpm arch status\` to list nodes.`);
  }
  const nodes: NodeHealth[] = [target];
  if (withDependents) {
    for (const depFqn of target.upstreamDependents) {
      const dep = snapshot.nodes[depFqn];
      if (dep) nodes.push(dep);
    }
  }
  return nodes;
}

function handleStatus(args: ParsedCliArgs, snapshot: TestStatusSnapshot): number {
  const [fqn] = args.positionals;
  if (fqn) {
    const node = snapshot.nodes[fqn];
    if (!node) {
      throw new Error(
        `Unknown architecture node "${fqn}". Run \`pnpm arch status\` to list nodes.`,
      );
    }
    console.log(args.json ? JSON.stringify(node, null, 2) : formatNodeDetails(node));
    return 0;
  }
  if (args.json) {
    const filtered =
      args.filterStatus === null
        ? snapshot
        : {
            ...snapshot,
            nodes: Object.fromEntries(
              Object.entries(snapshot.nodes).filter(([, n]) => n.status === args.filterStatus),
            ),
          };
    console.log(JSON.stringify(filtered, null, 2));
    return 0;
  }
  console.log(formatSummary(snapshot, args.filterStatus));
  return 0;
}

function assertVerifiableFiles(
  fqn: string,
  vitestFiles: readonly string[],
  pipeTests: readonly string[],
): void {
  if (vitestFiles.length > 0) return;
  const message =
    pipeTests.length > 0
      ? `${fqn} only has Tinybird pipe tests (${pipeTests.join(", ")}); run \`pnpm tinybird:local\`.`
      : `${fqn} has no mapped Vitest test files to verify.`;
  throw new Error(message);
}

function printVerifiedNodes(nodes: readonly NodeHealth[], args: ParsedCliArgs): void {
  if (args.json) {
    console.log(JSON.stringify(args.withDependents ? { nodes } : nodes[0], null, 2));
  } else {
    console.log(nodes.map(formatNodeDetails).join("\n\n"));
  }
}

function persistSnapshot(snapshot: TestStatusSnapshot): void {
  writeTestStatusSnapshot(snapshot, join(repoRoot, DEFAULT_SNAPSHOT_FILE));
  writeTestStatusSnapshot(snapshot, join(architectureDir, "public/test-status.json"));
}

function handleVerify(
  args: ParsedCliArgs,
  model: Awaited<ReturnType<typeof loadModel>>,
  testMap: TestMap,
  initialSnapshot: TestStatusSnapshot,
): number {
  const [fqn] = args.positionals;
  if (!fqn) throw new Error("verify requires a node FQN, e.g. splitch.evaluation-api.evaluate");
  const targets = collectVerificationNodes(initialSnapshot, fqn, args.withDependents);
  const vitestFiles = [
    ...new Set(targets.flatMap((node) => [...node.unitTests, ...node.integrationTests])),
  ].sort();
  const pipeTests = [...new Set(targets.flatMap((node) => node.pipeTests))].sort();
  assertVerifiableFiles(fqn, vitestFiles, pipeTests);
  let store = readRecordedStore(join(repoRoot, DEFAULT_RESULTS_FILE));
  let exitCode = 0;
  for (const group of groupVitestTargets(vitestFiles, repoRoot)) {
    const run = runPackageVitest(
      group.pkgName,
      group.hasExplicitVitestConfig,
      group.files,
      testMap,
      repoRoot,
      args.json,
    );
    store = mergeRecordedResults(store, run.recorded);
    if (run.exitCode !== 0) exitCode = 1;
  }
  writeRecordedStore(store, join(repoRoot, DEFAULT_RESULTS_FILE));
  const updated = evaluateTestStatus(model, testMap, store, repoRoot);
  persistSnapshot(updated);
  if (args.writeMcpOverlay) writeMcpOverlay(updated);
  const refreshed = targets
    .map((target) => updated.nodes[target.fqn])
    .filter((node): node is NodeHealth => node !== undefined);
  printVerifiedNodes(refreshed, args);
  return exitCode;
}

function handleRecord(
  args: ParsedCliArgs,
  model: Awaited<ReturnType<typeof loadModel>>,
  testMap: TestMap,
): number {
  if (args.positionals.length === 0) {
    throw new Error("record requires one or more Vitest JSON report file paths");
  }
  let store = readRecordedStore(join(repoRoot, DEFAULT_RESULTS_FILE));
  let recordedCount = 0;
  for (const rawPath of args.positionals) {
    const absPath = resolve(process.env.INIT_CWD ?? process.cwd(), rawPath);
    const report = JSON.parse(readFileSync(absPath, "utf8")) as VitestJsonReport;
    const incoming = parseVitestReport(report, testMap, repoRoot);
    recordedCount += incoming.length;
    store = mergeRecordedResults(store, incoming);
  }
  writeRecordedStore(store, join(repoRoot, DEFAULT_RESULTS_FILE));
  const snapshot = evaluateTestStatus(model, testMap, store, repoRoot);
  persistSnapshot(snapshot);
  if (args.writeMcpOverlay) writeMcpOverlay(snapshot);
  if (args.json) {
    console.log(
      JSON.stringify({ recordedFiles: recordedCount, summary: snapshot.summary }, null, 2),
    );
  } else {
    console.log(`Recorded ${recordedCount} test file result(s).`);
    console.log(formatSummary(snapshot, args.filterStatus));
  }
  return 0;
}

async function main(argv: readonly string[]): Promise<number> {
  const args = parseCliArgs(argv);
  if (args.command === "help") {
    console.log(usage());
    return 0;
  }
  if (args.command === "mcp-overlay" && args.clear) {
    const removed = clearMcpOverlay();
    console.log(removed ? "Removed model/test-status.local.c4." : "No local MCP overlay found.");
    return 0;
  }
  const model = await loadModel();
  const testMap = buildTestMap(model, repoRoot);
  if (args.command === "record") return handleRecord(args, model, testMap);
  const store = readRecordedStore(join(repoRoot, DEFAULT_RESULTS_FILE));
  const snapshot = evaluateTestStatus(model, testMap, store, repoRoot);
  persistSnapshot(snapshot);
  if (args.command === "mcp-overlay") {
    writeMcpOverlay(snapshot);
    console.log("Wrote model/test-status.local.c4.");
    return 0;
  }
  if (args.command === "verify") return handleVerify(args, model, testMap, snapshot);
  if (args.writeMcpOverlay) writeMcpOverlay(snapshot);
  return handleStatus(args, snapshot);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
