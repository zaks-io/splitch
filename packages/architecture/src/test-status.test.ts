import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { evaluateTestStatus } from "./test-status";
import {
  emptyRecordedStore,
  mergeRecordedResults,
  parseVitestReport,
  renderMcpOverlay,
} from "./test-status-store";
import { buildTestMap } from "./tests-map";

function writeRepoFile(root: string, relPath: string, content: string): string {
  const full = join(root, relPath);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
  return full;
}

function setupFixture(roots: string[]) {
  const root = mkdtempSync(join(tmpdir(), "splitch-test-status-"));
  roots.push(root);
  writeRepoFile(
    root,
    "apps/evaluation-api/package.json",
    JSON.stringify({ name: "@splitch/evaluation-api", scripts: { test: "vitest run" } }),
  );
  const evalFile = writeRepoFile(
    root,
    "apps/evaluation-api/src/evaluate.ts",
    "export const evalFlag = () => true;",
  );
  const evalTest = writeRepoFile(
    root,
    "apps/evaluation-api/src/evaluate.test.ts",
    'import { evalFlag } from "./evaluate";\nvoid evalFlag;',
  );
  const assignFile = writeRepoFile(
    root,
    "apps/evaluation-api/src/assign.ts",
    "export const assign = () => 1;",
  );
  const model = {
    elements: [
      { fqn: "splitch.evaluation-api", kind: "worker", metadata: {} },
      { fqn: "splitch.evaluation-api.evaluate", kind: "component", metadata: {} },
      { fqn: "splitch.evaluation-api.assignment", kind: "component", metadata: {} },
    ],
    relationships: [
      {
        source: "splitch.evaluation-api.evaluate",
        target: "splitch.evaluation-api.assignment",
        kind: "calls",
        metadata: {},
      },
    ],
    links: [
      {
        owner: "splitch.evaluation-api.evaluate",
        url: evalFile,
        resolved: pathToFileURL(evalFile).href,
      },
      {
        owner: "splitch.evaluation-api.assignment",
        url: assignFile,
        resolved: pathToFileURL(assignFile).href,
      },
    ],
    titles: new Map([
      ["splitch.evaluation-api", "Evaluation Worker"],
      ["splitch.evaluation-api.evaluate", "Evaluate"],
      ["splitch.evaluation-api.assignment", "Assignment"],
    ]),
  };
  const testMap = buildTestMap(model, root);
  return { root, evalFile, evalTest, model, testMap };
}

describe("test-status", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it("tracks passing, failing, stale on source edits, and untested states honestly", () => {
    const { root, evalFile, evalTest, model, testMap } = setupFixture(roots);

    // 1. Before any test run: mapped component is stale, unmapped component is untested.
    const initial = evaluateTestStatus(
      model,
      testMap,
      emptyRecordedStore(),
      root,
      "2026-12-10T00:00:00Z",
    );
    expect(initial.nodes["splitch.evaluation-api.evaluate"]?.status).toBe("stale");
    expect(initial.nodes["splitch.evaluation-api.evaluate"]?.staleReasons).toEqual([
      "apps/evaluation-api/src/evaluate.test.ts has no recorded test run",
    ]);
    expect(initial.nodes["splitch.evaluation-api.assignment"]?.status).toBe("untested");
    expect(initial.nodes["splitch.evaluation-api.assignment"]?.upstreamDependents).toEqual([
      "splitch.evaluation-api.evaluate",
    ]);

    // 2. After recording a passing Vitest report: component and container become passing.
    const passing = parseVitestReport(
      {
        success: true,
        testResults: [
          {
            name: evalTest,
            status: "passed",
            startTime: 100,
            endTime: 145,
            assertionResults: [
              { fullName: "evaluate resolves variant", status: "passed", failureMessages: [] },
              { fullName: "evaluate emits exposure", status: "passed", failureMessages: [] },
            ],
          },
        ],
      },
      testMap,
      root,
      "2026-12-10T00:01:00Z",
    );
    const store = mergeRecordedResults(emptyRecordedStore(), passing);
    const green = evaluateTestStatus(model, testMap, store, root, "2026-12-10T00:02:00Z");
    expect(green.nodes["splitch.evaluation-api.evaluate"]?.status).toBe("passing");
    expect(green.nodes["splitch.evaluation-api.evaluate"]?.counts.testsPassed).toBe(2);
    expect(green.nodes["splitch.evaluation-api"]?.status).toBe("passing");
    expect(green.nodes["splitch.evaluation-api.evaluate"]?.verifyCommands).toEqual([
      "pnpm --filter @splitch/evaluation-api exec vitest run src/evaluate.test.ts",
    ]);

    // 3. Modifying the owned production file flips status from passing -> stale immediately.
    writeFileSync(evalFile, "export const evalFlag = () => false;");
    const stale = evaluateTestStatus(model, testMap, store, root, "2026-12-10T00:03:00Z");
    expect(stale.nodes["splitch.evaluation-api.evaluate"]?.status).toBe("stale");
    expect(stale.nodes["splitch.evaluation-api.evaluate"]?.staleReasons).toEqual([
      "apps/evaluation-api/src/evaluate.ts modified since last test run",
    ]);
    expect(stale.nodes["splitch.evaluation-api"]?.status).toBe("stale");

    // 4. Recording a failing run captures the failing case and surfaces failing status.
    const failing = parseVitestReport(
      {
        success: false,
        testResults: [
          {
            name: evalTest,
            status: "failed",
            assertionResults: [
              {
                fullName: "evaluate resolves variant",
                status: "failed",
                failureMessages: ["AssertionError: expected false to be true"],
              },
            ],
          },
        ],
      },
      testMap,
      root,
      "2026-12-10T00:04:00Z",
    );
    const failedStore = mergeRecordedResults(store, failing);
    const red = evaluateTestStatus(model, testMap, failedStore, root, "2026-12-10T00:05:00Z");
    expect(red.nodes["splitch.evaluation-api.evaluate"]?.status).toBe("failing");
    expect(red.nodes["splitch.evaluation-api.evaluate"]?.failingCases).toEqual([
      {
        file: "apps/evaluation-api/src/evaluate.test.ts",
        name: "evaluate resolves variant",
        message: "AssertionError: expected false to be true",
      },
    ]);
    expect(red.nodes["splitch.evaluation-api"]?.status).toBe("failing");

    // 5. MCP overlay renders clean LikeC4 metadata blocks.
    const overlay = renderMcpOverlay(red);
    expect(overlay).toContain('testStatus "failing"');
    expect(overlay).toContain("extend splitch.evaluation-api.evaluate");
    expect(overlay).toContain('testStatus "untested"');
  });
});
