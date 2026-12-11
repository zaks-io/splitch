import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { loadModel } from "./model";
import { buildTestMap } from "./tests-map";

function createFile(root: string, relPath: string, content: string): string {
  const full = join(root, relPath);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
  return full;
}

describe("buildTestMap", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function makeRepo() {
    const root = mkdtempSync(join(tmpdir(), "splitch-tests-map-"));
    roots.push(root);
    return root;
  }

  it("attributes focused unit tests to components and broad or harness tests to the Worker", () => {
    const root = makeRepo();
    const evalFile = createFile(root, "apps/evaluation-api/src/evaluate.ts", "export const x = 1;");
    const assignFile = createFile(root, "apps/evaluation-api/src/assign.ts", "export const y = 2;");
    const providerFile = createFile(
      root,
      "apps/evaluation-api/src/provider.ts",
      "export const p = 3;",
    );
    const authFile = createFile(root, "apps/evaluation-api/src/auth.ts", "export const a = 4;");
    createFile(root, "apps/evaluation-api/src/test-harness.ts", "export const harness = () => {};");
    createFile(
      root,
      "apps/evaluation-api/src/evaluate.test.ts",
      'import { x } from "./evaluate";\nimport type { y } from "./assign";\nvoid x;',
    );
    createFile(
      root,
      "apps/evaluation-api/src/broad.test.ts",
      [
        'import { x } from "./evaluate";',
        'import { y } from "./assign";',
        'import { p } from "./provider";',
        'import { a } from "./auth";',
        "void [x, y, p, a];",
      ].join("\n"),
    );
    createFile(
      root,
      "apps/evaluation-api/src/integration.test.ts",
      'import { harness } from "./test-harness";\nvoid harness;',
    );

    const map = buildTestMap(
      {
        elements: [
          { fqn: "splitch.evaluation-api", kind: "worker", metadata: {} },
          { fqn: "splitch.evaluation-api.evaluate", kind: "component", metadata: {} },
          { fqn: "splitch.evaluation-api.assignment", kind: "component", metadata: {} },
          { fqn: "splitch.evaluation-api.provider", kind: "component", metadata: {} },
          { fqn: "splitch.evaluation-api.auth", kind: "component", metadata: {} },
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
          {
            owner: "splitch.evaluation-api.provider",
            url: providerFile,
            resolved: pathToFileURL(providerFile).href,
          },
          {
            owner: "splitch.evaluation-api.auth",
            url: authFile,
            resolved: pathToFileURL(authFile).href,
          },
        ],
      },
      root,
    );

    // Type-only import of ./assign does not attribute evaluate.test.ts to assignment.
    expect(map.byNode.get("splitch.evaluation-api.evaluate")?.unitTests).toEqual([
      "apps/evaluation-api/src/evaluate.test.ts",
    ]);
    expect(map.byNode.get("splitch.evaluation-api.assignment")).toBeUndefined();
    expect(map.byNode.get("splitch.evaluation-api")?.integrationTests).toEqual([
      "apps/evaluation-api/src/broad.test.ts",
      "apps/evaluation-api/src/integration.test.ts",
    ]);
    expect(map.ownedSourceFiles.get("splitch.evaluation-api.evaluate")).toEqual([
      "apps/evaluation-api/src/evaluate.ts",
    ]);
  });

  it("resolves package #imports aliases, route area prefixes, packages, and Tinybird YAML tests", () => {
    const root = makeRepo();
    createFile(
      root,
      "apps/control-panel/package.json",
      JSON.stringify({ imports: { "#lib/*": "./src/lib/*.ts" } }),
    );
    const flagsLib = createFile(
      root,
      "apps/control-panel/src/lib/flags/f.ts",
      "export const f = 1;",
    );
    createFile(
      root,
      "apps/control-panel/src/routes/$orgSlug.$appSlug.$env.flags.tsx",
      "export const route = 1;",
    );
    createFile(
      root,
      "apps/control-panel/src/flags-page.test.tsx",
      'import { f } from "#lib/flags/f";\nimport { route } from "./routes/$orgSlug.$appSlug.$env.flags";\nvoid [f, route];',
    );
    createFile(root, "packages/stats/src/ztest.test.ts", "export {};");
    createFile(root, "infra/tinybird/pipes/analysis_run_inputs.pipe", "NODE n SQL > SELECT 1");
    createFile(root, "infra/tinybird/tests/analysis_run_inputs.yaml", "- name: ok\n");

    const map = buildTestMap(
      {
        elements: [
          { fqn: "splitch.control-panel", kind: "webapp", metadata: {} },
          {
            fqn: "splitch.control-panel.flags",
            kind: "component",
            metadata: { routeIdPrefixes: ["$orgSlug.$appSlug.$env.flags"] },
          },
          { fqn: "splitch.shared-packages.stats", kind: "library", metadata: {} },
          { fqn: "splitch.tinybird.analysis_run_inputs", kind: "pipe", metadata: {} },
        ],
        links: [
          {
            owner: "splitch.control-panel.flags",
            url: flagsLib,
            resolved: pathToFileURL(flagsLib).href,
          },
        ],
      },
      root,
    );

    expect(map.byNode.get("splitch.control-panel.flags")?.unitTests).toEqual([
      "apps/control-panel/src/flags-page.test.tsx",
    ]);
    expect(map.byNode.get("splitch.shared-packages.stats")?.unitTests).toEqual([
      "packages/stats/src/ztest.test.ts",
    ]);
    expect(map.byNode.get("splitch.tinybird.analysis_run_inputs")?.pipeTests).toEqual([
      "infra/tinybird/tests/analysis_run_inputs.yaml",
    ]);
    expect(map.ownedSourceFiles.get("splitch.tinybird.analysis_run_inputs")).toEqual([
      "infra/tinybird/pipes/analysis_run_inputs.pipe",
    ]);
  });
});

describe("buildTestMap against splitch repository", () => {
  it("maps tests across the real splitch repository", async () => {
    const model = await loadModel();
    const map = buildTestMap(model);

    expect(map.byTestFile.size).toBeGreaterThan(100);
    expect(map.byNode.get("splitch.evaluation-api.evaluate")?.unitTests).toContain(
      "apps/evaluation-api/src/evaluate.test.ts",
    );
    expect(map.byNode.get("splitch.analysis-api.results")?.unitTests).toContain(
      "apps/analysis-api/src/results.test.ts",
    );
    expect(map.byNode.get("splitch.tinybird.analysis_run_inputs")?.pipeTests).toEqual([
      "infra/tinybird/tests/analysis_run_inputs.yaml",
    ]);
  });
});
