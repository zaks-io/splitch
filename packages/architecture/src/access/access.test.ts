import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { bindingOperations } from "./bindings";
import { type Access, accessProblems } from "./check";
import { d1Access } from "./d1";
import { ownershipAttribution, sourceOwners } from "./ownership";
import { calleeName, sourceProgram } from "./program";
import { sqlAccesses } from "./sql";

const fixtures = resolve("fixtures");
const file = (name: string) => resolve(fixtures, name);
const fixture = (files: Record<string, string>) =>
  sourceProgram(new Map(Object.entries(files).map(([name, text]) => [file(name), text])));

const kvCode = `
  interface KVNamespace { get(key: string): string | null; put(key: string, value: string): void }
  interface Env { FIRST: KVNamespace; SECOND: KVNamespace }
  declare const env: Env;
`;

function kvAccesses(code: string) {
  const program = fixture({ "worker.ts": kvCode + code });
  const operations = bindingOperations(program, [
    { kind: "kv", name: "FIRST", namespaceId: "first" },
    { kind: "kv", name: "SECOND", namespaceId: "second" },
  ]);
  return program.calls.flatMap((call) => operations.operations(call));
}

describe("binding resolution", () => {
  it("finds a destructured binding through a reassigned alias", () => {
    const accesses = kvAccesses(`
      const { FIRST: original } = env;
      let alias: KVNamespace;
      alias = original;
      alias.get("key");
    `);
    expect(accesses.map(({ binding, kind }) => [binding, kind])).toEqual([["FIRST", "reads"]]);
  });

  it("puts a lexical parameter's access at each call site", () => {
    const accesses = kvAccesses(`
      function store(kv: KVNamespace) { kv.put("key", "value"); }
      store(env.FIRST);
      store(env.SECOND);
    `);
    expect(accesses.map(({ binding, site }) => [binding, site.getText()])).toEqual([
      ["FIRST", "store(env.FIRST)"],
      ["SECOND", "store(env.SECOND)"],
    ]);
  });

  it("resolves a captured factory parameter without crediting composition", () => {
    const accesses = kvAccesses(`
      function factory(kv: KVNamespace) { return () => kv.get("key"); }
      const read = factory(env.SECOND);
      read();
    `);
    expect(accesses.map(({ binding, site }) => [binding, site.getText()])).toEqual([
      ["SECOND", 'kv.get("key")'],
    ]);
  });

  it("follows a constructor property and a field on the injected options", () => {
    const accesses = kvAccesses(`
      interface Options { store: KVNamespace }
      class Component {
        constructor(private readonly options: Options) {}
        load() { return this.options.store.get("key"); }
      }
      new Component({ store: env.FIRST }).load();
    `);
    expect(accesses.map(({ binding }) => binding)).toEqual(["FIRST"]);
  });

  it("unwraps an injected property returned by a wrapper", () => {
    const accesses = kvAccesses(`
      function wrap(store: KVNamespace): { store: KVNamespace } { return { store }; }
      const wrapped = wrap(env.SECOND);
      wrapped.store.put("key", "value");
    `);
    expect(accesses.map(({ binding, kind }) => [binding, kind])).toEqual([["SECOND", "writes"]]);
  });

  it("keeps the branches of a nested discriminated selector apart", () => {
    const accesses = kvAccesses(`
      function write(a: "left" | "right", b: "one" | "two") {
        const store = a === "left" ? (b === "one" ? env.FIRST : env.SECOND) : env.FIRST;
        store.put("key", "value");
      }
      declare const a: "left" | "right";
      declare const b: "one" | "two";
      write(a, b);
    `);
    expect(accesses.map(({ binding }) => binding).sort()).toEqual(["FIRST", "FIRST", "SECOND"]);
  });

  it("names both candidate bindings for an ambiguous call", () => {
    expect(() =>
      kvAccesses(`
      declare const enabled: boolean;
      const store = enabled ? env.FIRST : env.SECOND;
      store.get("key");
    `),
    ).toThrow(/worker.ts:\d+: cannot resolve kv binding \(FIRST, SECOND\)/);
  });
});

describe("D1 access", () => {
  it("summarizes a facade method through a helper's table parameter", () => {
    const repo = `
      interface D1Database { prepare(query: string): unknown }
      function drop(db: D1Database, table: "events" | "visitors") {
        db.prepare(\`DELETE FROM \${table} WHERE id IN (SELECT id FROM expired)\`);
      }
      export const createRepository = (db: D1Database) => ({
        deleteEvents() { drop(db, "events"); },
        deleteVisitors() { drop(db, "visitors"); },
      });
    `;
    const program = fixture({
      "db/repo/index.ts": repo,
      "worker.ts": `
        import { createRepository } from "./db/repo/index";
        declare const db: Parameters<typeof createRepository>[0];
        createRepository(db).deleteEvents();
      `,
    });
    const call = program.calls.find(({ expression }) => calleeName(expression) === "deleteEvents");
    if (!call) throw new Error("Missing fixture facade call");
    expect(
      d1Access(program, "/db/repo/")
        .facade(call)
        ?.map(({ access }) => access),
    ).toEqual([
      { kind: "writes", table: "events", event: "delete" },
      { kind: "reads", table: "expired" },
    ]);
  });

  it("derives each known SQL alternative and reports an unknown one", () => {
    const program = fixture({
      "db/repo/index.ts": `
        interface D1Database { prepare(query: string): unknown }
        export const createRepository = (db: D1Database) => ({
          deleteKnown(flag: boolean) {
            db.prepare(flag ? "DELETE FROM events" : "DELETE FROM visitors");
          },
          deleteFiltered(flag: boolean, predicate: string) {
            db.prepare(flag ? "DELETE FROM events" : "DELETE FROM visitors WHERE " + predicate);
          },
        });
      `,
      "worker.ts": `
        import { createRepository } from "./db/repo/index";
        declare const db: Parameters<typeof createRepository>[0];
        const repo = createRepository(db);
        repo.deleteKnown(true);
        repo.deleteFiltered(true, "id = ?");
      `,
    });
    const access = d1Access(program, "/db/repo/");
    const facade = (method: string) => {
      const call = program.calls.find(({ expression }) => calleeName(expression) === method);
      if (!call) throw new Error(`Missing fixture call to ${method}`);
      return access.facade(call)?.map(({ access }) => access.table);
    };
    expect(facade("deleteKnown")).toEqual(["events", "visitors"]);
    expect(() => facade("deleteFiltered")).toThrow(/cannot determine D1 SQL statement/);
  });

  it("ignores CTE names and distinguishes the write target from input tables", () => {
    expect(
      sqlAccesses(`
      WITH expired AS (SELECT id FROM "pending"), second AS (SELECT id FROM expired)
      DELETE FROM \`events\` WHERE id IN (SELECT id FROM second JOIN limits USING (id));
    `),
    ).toEqual([
      { kind: "reads", table: "pending" },
      { kind: "writes", table: "events", event: "delete" },
      { kind: "reads", table: "limits" },
    ]);
    expect(() => sqlAccesses("UPDATE ? SET value = ?")).toThrow("cannot determine D1 SQL table");
  });

  const facetRepo = `
    interface D1Database { prepare(query: string): unknown }
    export function createRepository(db: D1Database) {
      return {
        identity: {
          deleteDeviceRefreshSession(hash: string) {
            db.prepare("DELETE FROM device_refresh_sessions WHERE hash = ?");
          },
        },
      };
    }
  `;
  const narrowStore = `
    interface Del { deleteDeviceRefreshSession(hash: string): void }
  `;

  it("resolves a Repository facet passed through a narrow interface, field, and wrapper", () => {
    const program = fixture({
      "db/repo/index.ts": facetRepo,
      "worker.ts": `
        import { createRepository } from "./db/repo/index";
        declare const db: Parameters<typeof createRepository>[0];
        ${narrowStore}
        function wrap(repo: { identity: Del }): Del { return repo.identity; }
        class Component {
          constructor(private readonly store: Del) {}
          clear() {
            const alias = this.store;
            alias.deleteDeviceRefreshSession("hash");
          }
        }
        const repo = createRepository(db);
        new Component(wrap(repo)).clear();
      `,
    });
    const call = program.calls.find(
      ({ expression }) => calleeName(expression) === "deleteDeviceRefreshSession",
    );
    if (!call) throw new Error("Missing fixture facade call");
    expect(
      d1Access(program, "/db/repo/")
        .facade(call)
        ?.map(({ access }) => access),
    ).toEqual([{ kind: "writes", table: "device_refresh_sessions", event: "delete" }]);
  });

  it("reports a narrow Repository interface with no resolvable origin", () => {
    const program = fixture({
      "db/repo/index.ts": facetRepo,
      "worker.ts": `
        ${narrowStore}
        declare const store: Del;
        store.deleteDeviceRefreshSession("hash");
      `,
    });
    const call = program.calls.find(
      ({ expression }) => calleeName(expression) === "deleteDeviceRefreshSession",
    );
    if (!call) throw new Error("Missing fixture facade call");
    expect(() => d1Access(program, "/db/repo/").facade(call)).toThrow(
      /cannot resolve D1 Repository binding/,
    );
  });
});

describe("source attribution", () => {
  it("credits both callers and prefers a scoped link to the directory", () => {
    const program = fixture({
      "helper.ts": "export function access() { return operation(); }",
      "routes/handler.ts":
        'import { access } from "../helper"; export function scoped() { access(); } export function other() { access(); }',
    });
    const node = program.calls.find(({ expression }) => calleeName(expression) === "operation");
    if (!node) throw new Error("Missing fixture access");
    const lookup = sourceOwners({
      links: [
        {
          owner: "splitch.worker.directory",
          url: "",
          resolved: pathToFileURL(file("routes")).href,
        },
        {
          owner: "splitch.worker.scoped",
          url: "",
          resolved: `${pathToFileURL(file("routes/handler.ts")).href}#scoped`,
        },
      ],
      elements: ["directory", "scoped"].map((name) => ({
        fqn: `splitch.worker.${name}`,
        kind: "component",
        metadata: {},
      })),
    });
    const result = ownershipAttribution(lookup, "splitch.worker", program)(node);
    expect(result.errors).toEqual([]);
    expect(result.owners.sort()).toEqual(["splitch.worker.directory", "splitch.worker.scoped"]);
  });

  it("reports missing and stale edges and accepts reads covered by writes", () => {
    const source = "splitch.worker.component";
    const target = "splitch.kv.active";
    const stale = "splitch.kv.stale";
    const location = "worker.ts:8";
    const write: Access = {
      source,
      target,
      location,
      kind: "writes",
      store: "kv",
      binding: "ACTIVE",
    };
    const model = {
      elements: [
        { fqn: "splitch.worker", kind: "worker", metadata: {} },
        { fqn: target, kind: "kvNamespace", metadata: {} },
        { fqn: stale, kind: "kvNamespace", metadata: {} },
      ],
      relationships: [{ source, target: stale, kind: "reads", metadata: {} }],
      links: [],
      flows: [],
      journeys: [],
      scopedViews: [],
    };
    expect(accessProblems(model, [write])).toEqual([
      `Missing access: ${source} -[writes]-> ${target} (${location})`,
      `Unexpected access: ${source} -[reads]-> ${stale}`,
    ]);
    model.relationships = [{ source, target, kind: "writes", metadata: {} }];
    expect(accessProblems(model, [write, { ...write, kind: "reads" }])).toEqual([]);
  });
});
