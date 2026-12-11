import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";
import { unsafeFaultLogs } from "./test-support/fault-log-wiring";
import { reportedFaultRethrows } from "./test-support/fault-runtime-wiring";
import { unsafeStackWrites } from "./test-support/fault-stack-wiring";
import { sourceFiles } from "./test-support/workspace-sources";

const repoRoot = new URL("../../../", import.meta.url).pathname;

function workspaceSources(workspace: string): string[] {
  return readdirSync(join(repoRoot, workspace), { withFileTypes: true }).flatMap((entry) => {
    if (!entry.isDirectory()) return [];
    const directory = join(repoRoot, workspace, entry.name, "src");
    return ts.sys.directoryExists(directory) ? sourceFiles(directory) : [];
  });
}

function violationsIn(text: string, file = "fixture.ts"): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  // Public refusal contracts also use `fault` for domain codes or explanations.
  // Worker report producers, including callback-based sinks, must serialize it.
  const isWorkerReporter =
    /\b(createWorkerFaultReporter|createWorkerObservability|onFault|reduceRequestError)\b/.test(
      text,
    );
  const violations: string[] = [];
  function visit(node: ts.Node): void {
    if (
      (ts.isPropertyAssignment(node) || ts.isVariableDeclaration(node)) &&
      node.name.getText(source).replaceAll(/["']/g, "") === "fault" &&
      node.initializer
    ) {
      const initializer = node.initializer;
      const usesSerializer =
        ts.isCallExpression(initializer) &&
        ts.isIdentifier(initializer.expression) &&
        initializer.expression.text === "serializeFault";
      let usesStack = false;
      function findStack(child: ts.Node): void {
        if (
          (ts.isPropertyAccessExpression(child) && child.name.text === "stack") ||
          (ts.isElementAccessExpression(child) &&
            ts.isStringLiteral(child.argumentExpression) &&
            child.argumentExpression.text === "stack")
        )
          usesStack = true;
        ts.forEachChild(child, findStack);
      }
      findStack(initializer);
      if (usesStack || (isWorkerReporter && !usesSerializer)) {
        violations.push(`${relative(repoRoot, file)}: use serializeFault for fault detail`);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return violations;
}

it("uses shared serialization for every Worker fault producer", () => {
  const violations = ["apps", "packages"]
    .flatMap(workspaceSources)
    .flatMap((file) => violationsIn(readFileSync(file, "utf8"), file));
  expect(violations).toEqual([]);
});

it("preserves engine stack trust throughout application and package source", () => {
  const violations = ["apps", "packages"]
    .flatMap((workspace) => sourceFiles(join(repoRoot, workspace)))
    .flatMap((file) => guardViolations(file, unsafeStackWrites));
  expect(violations).toEqual([]);
});

it("does not rethrow reported faults into the Worker runtime", () => {
  const violations = ["control-plane-api", "event-ingest-api", "mcp-server"]
    .flatMap((app) => sourceFiles(join(repoRoot, "apps", app, "src")))
    .flatMap((file) => guardViolations(file, reportedFaultRethrows));
  expect(violations).toEqual([]);
});

function guardViolations(file: string, guard: (source: ts.SourceFile) => number[]): string[] {
  return guard(
    ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true),
  ).map((line) => `${relative(repoRoot, file)}:${line}`);
}

it("serializes caught errors at every Control Plane, Event Ingest and MCP log boundary", () => {
  const violations = ["control-plane-api", "event-ingest-api", "mcp-server"]
    .flatMap((app) => sourceFiles(join(repoRoot, "apps", app, "src")))
    .flatMap((file) =>
      unsafeFaultLogs(
        ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true),
      ).map((line) => `${relative(repoRoot, file)}:${line}`),
    );
  expect(violations).toEqual([]);
});
