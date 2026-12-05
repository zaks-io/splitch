import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadDeployedWorkers } from "./conformance/wrangler";
import { sourceProgram, workerSourceProgram } from "./tinybird-access-program";
import { tinybirdAccess } from "./tinybird-access-source";
import { workerApps } from "./workspace";

function scan(files: ReadonlyMap<string, string>, isLinked: (path: string) => boolean) {
  return tinybirdAccess(sourceProgram(files), isLinked);
}

describe("Tinybird access source", () => {
  it("rejects a delete path with a datasource that cannot be read", () => {
    const path = join(workerApps["analysis-api"], "src/unknown-delete.ts");
    const code = `new URL(\`/v0/datasources/\${lookupDatasource()}/delete\`, apiUrl);`;
    expect(() => scan(new Map([[path, code]]), () => true)).toThrow(
      "unknown-delete.ts:1: cannot resolve Tinybird deletion datasource",
    );
  });

  it("rejects unknown Tinybird API paths", () => {
    const path = join(workerApps["analysis-api"], "src/unrecognized.ts");
    const code = 'new URL("/v0/unknown", apiUrl);';
    expect(() => scan(new Map([[path, code]]), () => true)).toThrow(
      "unrecognized.ts:1: unclassified Tinybird API path /unknown",
    );
  });

  it.each([
    `const V0 = "/v0"; new URL(\`\${V0}/unclassified\`, apiUrl);`,
    `new URL(\`\${apiBase}/datasources/raw_events/replace\`, apiUrl);`,
  ])("rejects unsupported Tinybird URL shapes (%s)", (code) => {
    expect(() => scan(new Map([["unsupported.ts", code]]), () => true)).toThrow(
      "unsupported.ts:1: unclassified Tinybird API path",
    );
  });

  it.each([
    'new URL("/v0/datasources/" + datasource + "/delete", apiUrl);',
    'new URL("/v0" + "/pipes/unmodeled_pipe.json", apiUrl);',
    'new URL(base + ("/pipes/unmodeled_pipe.json"), apiUrl);',
  ])("rejects a Tinybird path built with + (%s)", (code) => {
    expect(() => scan(new Map([["composed.ts", code]]), () => true)).toThrow(
      "composed.ts:1: Tinybird API path built with +",
    );
  });

  it("ignores Turnstile site verification", () => {
    const code = 'fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify");';
    expect(scan(new Map([["turnstile.ts", code]]), () => true)).toEqual([]);
  });
});

describe("Tinybird access callers", () => {
  it("infers delete targets from imported calls", () => {
    const files = new Map([
      [
        "helper.ts",
        `export function remove(ds: string) { return new URL(\`/v0/datasources/\${ds}/delete\`, apiUrl); }`,
      ],
      ["caller.ts", 'import { remove as purge } from "./helper"; purge("raw_events");'],
      ["other-caller.ts", 'import * as ops from "./helper"; ops.remove("run_snapshots");'],
    ]);
    expect(scan(files, () => true).sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: resolve("caller.ts"), kind: "deletes", name: "raw_events" },
      { path: resolve("other-caller.ts"), kind: "deletes", name: "run_snapshots" },
    ]);
  });

  it("follows a same-file suppression wrapper to its cross-file caller", () => {
    const files = new Map([
      [
        "transport.ts",
        `function suppress() {
          const url = new URL("/v0/events", apiUrl);
          url.searchParams.set("name", "environment_exposure_status_deletions");
        }
        export function remove() { suppress(); }`,
      ],
      ["cleanup.ts", 'import { remove } from "./transport"; remove();'],
    ]);
    expect(scan(files, () => true)).toEqual([
      {
        path: resolve("cleanup.ts"),
        kind: "writes",
        name: "environment_exposure_status_deletions",
      },
    ]);
  });

  it.each(["[1].forEach(callback)", "const handler = { run: callback }", "({ callback })"])(
    "credits a function reference alongside a direct call: %s",
    (reference) => {
      const files = new Map([
        [
          "helper.ts",
          'export function purge() { return new URL("/v0/datasources/raw_events/delete", apiUrl); }',
        ],
        ["caller.ts", 'import { purge } from "./helper"; purge();'],
        ["reference.ts", `import { purge as callback } from "./helper"; ${reference};`],
      ]);
      expect(scan(files, () => true)).toEqual([
        { path: resolve("caller.ts"), kind: "deletes", name: "raw_events" },
        { path: resolve("reference.ts"), kind: "deletes", name: "raw_events" },
      ]);
      expect(() => scan(files, (path) => path !== resolve("reference.ts"))).toThrow(
        /reference\.ts:1: no linked component/,
      );
    },
  );

  it("credits a transport method handed to a runtime handler", () => {
    const files = new Map([
      [
        "transport.ts",
        `export const transport = {
          purge() { return new URL("/v0/datasources/raw_events/delete", apiUrl); },
        };`,
      ],
      ["caller.ts", 'import { transport } from "./transport"; transport.purge();'],
      [
        "handler.ts",
        'import { transport } from "./transport"; export default { queue: transport.purge };',
      ],
    ]);
    expect(scan(files, () => true)).toEqual([
      { path: resolve("caller.ts"), kind: "deletes", name: "raw_events" },
      { path: resolve("handler.ts"), kind: "deletes", name: "raw_events" },
    ]);
  });
});

describe("Tinybird access targets", () => {
  it.each([
    'const condition = "id IN (SELECT id FROM another_log)";',
    'const condition = enabled ? "id = 1" : "id = 1 UNION SELECT id FROM another_log";',
    `const condition = \`id = 1 JOIN \${"another_log"}\`;`,
    "declare const condition: string;",
  ])("rejects unsupported SQL interpolations: %s", (condition) => {
    const code = `
      ${condition}
      const url = new URL("/v0/sql", apiUrl);
      url.searchParams.set("q", \`SELECT count() FROM raw_events WHERE \${condition} FORMAT JSON\`);
    `;
    expect(() => scan(new Map([["sql.ts", code]]), () => true)).toThrow(
      /cannot resolve Tinybird SQL FROM target/,
    );
  });

  it("infers a truncate target in a path built from an API base", () => {
    const code = `const V0 = "/v0"; new URL(\`\${V0}/datasources/raw_events/truncate\`, apiUrl);`;
    expect(scan(new Map([["truncate.ts", code]]), () => true)).toEqual([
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
    expect(scan(new Map([["pipes.ts", code]]), () => true).map(({ name }) => name)).toEqual([
      "annotated_pipe",
      "generic_pipe",
    ]);
  });

  it("scopes a direct pipe call to its enclosing callable", () => {
    const code = `
      export async function load() { return tinybird.readPipe("scoped_pipe"); }
      tinybird.readPipe("top_level_pipe");
    `;
    const accesses = scan(new Map([["entry.ts", code]]), () => true);
    expect(accesses.map(({ name, caller }) => ({ name, caller }))).toEqual([
      { name: "scoped_pipe", caller: "load" },
      { name: "top_level_pipe", caller: undefined },
    ]);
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
    expect(scan(files, () => true)).toEqual([
      { path: resolve("caller.ts"), kind: "calls", name: "copy_one" },
      { path: resolve("caller.ts"), kind: "calls", name: "copy_two" },
    ]);
  });

  it("rejects a pipe name whose type is an arbitrary string", () => {
    const code = "declare const name: string; tinybird.readPipe(name);";
    expect(() => scan(new Map([["pipes.ts", code]]), () => true)).toThrow(
      "pipes.ts:1: cannot resolve Tinybird pipe name",
    );
  });

  it("reaches test-evaluation.ts from the deployed entry while excluding unimported tests", () => {
    const worker = loadDeployedWorkers().find(({ worker }) => worker === "evaluation-api");
    if (!worker) throw new Error("Evaluation Worker is missing");
    const directory = workerApps[worker.worker];
    const program = workerSourceProgram(worker.main, directory);
    const paths = program.files.map((file) => file.fileName);
    expect(paths).toContain(join(directory, "src/test-evaluation.ts"));
    expect(paths.filter((path) => path.endsWith(".test.ts"))).toEqual([]);
  });
});
