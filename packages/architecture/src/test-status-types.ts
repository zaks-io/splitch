export type NodeTestStatus = "passing" | "failing" | "stale" | "untested";

export interface FailingTestCase {
  file: string;
  name: string;
  message: string;
}

export interface NodeTestCounts {
  filesTotal: number;
  filesRecorded: number;
  filesPassing: number;
  filesFailing: number;
  filesStale: number;
  testsPassed: number;
  testsFailed: number;
  testsSkipped: number;
}

export interface NodeHealth {
  fqn: string;
  title: string;
  kind: string;
  status: NodeTestStatus;
  staleReasons: string[];
  unitTests: string[];
  integrationTests: string[];
  pipeTests: string[];
  counts: NodeTestCounts;
  failingCases: FailingTestCase[];
  lastRunAt: string | null;
  verifyCommands: string[];
  upstreamDependents: string[];
  downstreamDependencies: string[];
}

export interface TestStatusSummary {
  passing: number;
  failing: number;
  stale: number;
  untested: number;
  total: number;
}

export interface TestStatusSnapshot {
  version: 1;
  generatedAt: string;
  commitSha: string | null;
  summary: TestStatusSummary;
  nodes: Record<string, NodeHealth>;
}
