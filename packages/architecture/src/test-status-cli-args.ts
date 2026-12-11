import type { NodeHealth, NodeTestStatus, TestStatusSnapshot } from "./test-status-types";

const VALID_STATUSES = new Set<NodeTestStatus>(["passing", "failing", "stale", "untested"]);
const COMMANDS = new Set<ParsedCliArgs["command"]>([
  "status",
  "verify",
  "record",
  "mcp-overlay",
  "help",
]);

export interface ParsedCliArgs {
  command: "status" | "verify" | "record" | "mcp-overlay" | "help";
  positionals: string[];
  json: boolean;
  withDependents: boolean;
  writeMcpOverlay: boolean;
  clear: boolean;
  filterStatus: NodeTestStatus | null;
}

function isCommand(value: string): value is ParsedCliArgs["command"] {
  return COMMANDS.has(value as ParsedCliArgs["command"]);
}

function consumeFlag(arg: string, next: string | undefined, parsed: ParsedCliArgs): number {
  if (arg === "--json") {
    parsed.json = true;
    return 1;
  }
  if (arg === "--with-dependents") {
    parsed.withDependents = true;
    return 1;
  }
  if (arg === "--write-mcp-overlay") {
    parsed.writeMcpOverlay = true;
    return 1;
  }
  if (arg === "--clear") {
    parsed.clear = true;
    return 1;
  }
  if (arg === "--status") {
    if (!next || !VALID_STATUSES.has(next as NodeTestStatus)) {
      throw new Error("--status must be one of: passing, failing, stale, untested");
    }
    parsed.filterStatus = next as NodeTestStatus;
    return 2;
  }
  if (arg === "-h" || arg === "--help") {
    parsed.command = "help";
    return 1;
  }
  throw new Error(`Unknown option: ${arg}`);
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const parsed: ParsedCliArgs = {
    command: "status",
    positionals: [],
    json: false,
    withDependents: false,
    writeMcpOverlay: false,
    clear: false,
    filterStatus: null,
  };
  let index = 0;
  const first = argv[0];
  if (first && isCommand(first)) {
    parsed.command = first;
    index = 1;
  }
  while (index < argv.length) {
    const arg = argv[index];
    if (!arg) break;
    if (arg.startsWith("-")) {
      index += consumeFlag(arg, argv[index + 1], parsed);
    } else {
      parsed.positionals.push(arg);
      index += 1;
    }
  }
  return parsed;
}

function formatBoundedList(heading: string, items: readonly string[]): string[] {
  if (items.length === 0) return [];
  const shown = items.slice(0, 10).map((item) => `    - ${item}`);
  if (items.length > 10) shown.push(`    ... and ${items.length - 10} more`);
  return [heading, ...shown];
}

export function formatNodeDetails(node: NodeHealth): string {
  const lines = [
    `${node.fqn} (${node.title})`,
    `  status: ${node.status}`,
    `  files:  ${node.counts.filesPassing} passing, ${node.counts.filesFailing} failing, ${node.counts.filesStale} stale / ${node.counts.filesTotal} total`,
    `  tests:  ${node.counts.testsPassed} passed, ${node.counts.testsFailed} failed, ${node.counts.testsSkipped} skipped`,
    ...(node.lastRunAt ? [`  lastRun: ${node.lastRunAt}`] : []),
    ...formatBoundedList("  stale reasons:", node.staleReasons),
    ...formatBoundedList(
      "  failing tests:",
      node.failingCases.map((f) => `${f.file}: ${f.name} — ${f.message}`),
    ),
    ...(node.upstreamDependents.length > 0
      ? [`  upstream dependents: ${node.upstreamDependents.join(", ")}`]
      : []),
    ...(node.verifyCommands.length > 0
      ? ["  verify:", ...node.verifyCommands.map((cmd) => `    ${cmd}`)]
      : []),
  ];
  return lines.join("\n");
}

export function formatSummary(
  snapshot: TestStatusSnapshot,
  filterStatus: NodeTestStatus | null,
): string {
  const { passing, failing, stale, untested, total } = snapshot.summary;
  const header = `Architecture test health (${total} nodes): ${passing} passing, ${failing} failing, ${stale} stale, ${untested} untested`;
  const rows = Object.values(snapshot.nodes)
    .filter((node) => filterStatus === null || node.status === filterStatus)
    .map(
      (node) =>
        `  [${node.status.padEnd(8)}] ${node.fqn} (${node.counts.filesPassing}/${node.counts.filesTotal} files, ${node.counts.testsPassed} passed)`,
    );
  return [header, ...rows].join("\n");
}

export function usage(): string {
  return [
    "Usage: pnpm arch <command> [args] [options]",
    "",
    "Commands:",
    "  status [fqn]               Show test health for all nodes or one node FQN",
    "  verify <fqn>               Run scoped Vitest tests for a node and record results",
    "  record <report.json...>    Ingest Vitest JSON reports into .architecture/",
    "  mcp-overlay [--clear]      Write or clear model/test-status.local.c4 for likec4 mcp",
    "",
    "Options:",
    "  --json                     Output machine-readable JSON",
    "  --status <state>           Filter status list (passing|failing|stale|untested)",
    "  --with-dependents          Also verify 1-hop upstream dependent nodes",
    "  --write-mcp-overlay        Also update model/test-status.local.c4",
  ].join("\n");
}
