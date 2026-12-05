import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { sources } from "./tinybird-access-program";
import { tinybirdAccess } from "./tinybird-access-source";
import { architectureDir, workerApps } from "./workspace";

describe("Tinybird access source", () => {
  it("rejects a delete path with a datasource that cannot be read", () => {
    const path = join(workerApps["analysis-api"], "src/unknown-delete.ts");
    const code = `new URL(\`/v0/datasources/\${lookupDatasource()}/delete\`, apiUrl);`;
    expect(() => tinybirdAccess(new Map([[path, code]]), () => true)).toThrow(
      "unknown-delete.ts:1: cannot resolve Tinybird deletion datasource",
    );
  });

  it("rejects unknown Tinybird API paths", () => {
    const path = join(workerApps["analysis-api"], "src/unrecognized.ts");
    const code = 'new URL("/v0/unknown", apiUrl);';
    expect(() => tinybirdAccess(new Map([[path, code]]), () => true)).toThrow(
      "unrecognized.ts:1: unclassified Tinybird API path /unknown",
    );
  });

  it.each([
    `const V0 = "/v0"; new URL(\`\${V0}/unclassified\`, apiUrl);`,
    `new URL(\`\${apiBase}/datasources/raw_events/replace\`, apiUrl);`,
    'new URL("/v0/datasources/" + datasource + "/delete", apiUrl);',
  ])("rejects unsupported Tinybird URL shapes (%s)", (code) => {
    expect(() => tinybirdAccess(new Map([["unsupported.ts", code]]), () => true)).toThrow(
      "unsupported.ts:1: unclassified Tinybird API path",
    );
  });

  it("ignores Turnstile site verification", () => {
    const code = 'fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify");';
    expect(tinybirdAccess(new Map([["turnstile.ts", code]]), () => true)).toEqual([]);
  });

  it("infers delete targets from imported calls", () => {
    const files = new Map([
      [
        "helper.ts",
        `export function remove(ds: string) { return new URL(\`/v0/datasources/\${ds}/delete\`, apiUrl); }`,
      ],
      ["caller.ts", 'import { remove as purge } from "./helper"; purge("raw_events");'],
      ["other-caller.ts", 'import * as ops from "./helper"; ops.remove("run_snapshots");'],
    ]);
    expect(tinybirdAccess(files, () => true).sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: resolve("caller.ts"), kind: "deletes", name: "raw_events" },
      { path: resolve("other-caller.ts"), kind: "deletes", name: "run_snapshots" },
    ]);
  });

  it("infers a truncate target in a path built from an API base", () => {
    const code = `const V0 = "/v0"; new URL(\`\${V0}/datasources/raw_events/truncate\`, apiUrl);`;
    expect(tinybirdAccess(new Map([["truncate.ts", code]]), () => true)).toEqual([
      { path: resolve("truncate.ts"), kind: "deletes", name: "raw_events" },
    ]);
  });

  it("infers an annotated pipe constant and a generic call", () => {
    const code = `
      type PipeName = "annotated_pipe";
      const pipe: PipeName = "annotated_pipe";
      tinybird.readPipe(pipe);
      tinybird.readPipe<Row>("generic_pipe");
    `;
    expect(
      tinybirdAccess(new Map([["pipes.ts", code]]), () => true).map(({ name }) => name),
    ).toEqual(["annotated_pipe", "generic_pipe"]);
  });

  it("resolves pipe names forwarded through a helper and a typed property", () => {
    const files = new Map([
      ["helper.ts", "export function run(name: string) { tinybird.runCopyPipe(name); }"],
      [
        "caller.ts",
        `
        import { run } from "./helper";
        type Pipe = "copy_one" | "copy_two";
        declare const options: { pipe: Pipe };
        run(options.pipe);
      `,
      ],
    ]);
    expect(tinybirdAccess(files, () => true)).toEqual([
      { path: resolve("caller.ts"), kind: "calls", name: "copy_one" },
      { path: resolve("caller.ts"), kind: "calls", name: "copy_two" },
    ]);
  });

  it("rejects a pipe name whose type is an arbitrary string", () => {
    const code = "declare const name: string; tinybird.readPipe(name);";
    expect(() => tinybirdAccess(new Map([["pipes.ts", code]]), () => true)).toThrow(
      "pipes.ts:1: cannot resolve Tinybird pipe name",
    );
  });

  it("keeps production files whose names contain test", () => {
    const directory = mkdtempSync(join(architectureDir, "node_modules/.tinybird-sources-"));
    try {
      for (const name of [
        "ab-test-assignment.ts",
        "assignment.test.ts",
        "assignment.spec.ts",
        "results-test-support.ts",
      ]) {
        writeFileSync(join(directory, name), "");
      }
      expect([...sources(directory).keys()]).toEqual([join(directory, "ab-test-assignment.ts")]);
    } finally {
      rmSync(directory, { recursive: true });
    }
  });
});
