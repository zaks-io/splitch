import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import type { DeployedWorker } from "../conformance/wrangler";
import type { ModelSnapshot } from "../model";
import { workerApps } from "../workspace";
import { bindingOperations } from "./bindings";
import { type Access, accessProblems, deriveWorkerAccess } from "./check";
import { ownershipAttribution, sourceOwners } from "./ownership";
import { calleeName, sourceProgram } from "./program";
import { d1Triggers } from "./triggers";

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
  it("derives shard sends only for deployed names matching the indexed Env key", () => {
    const program = fixture({
      "worker.ts": `
      interface Queue { send(value: number): void }
      type Env = Record<\`SHARD_\${number}\`, Queue>;
      declare const env: Env, id: number;
      env[\`SHARD_\${id}\`].send(42);
    `,
    });
    const bindings = ["SHARD_0", "SHARD_15", "SHARD_DLQ_0"].map((name) => ({
      kind: "queue" as const,
      name,
      queue: name,
    }));
    const { operations } = bindingOperations(program, bindings);
    expect(program.calls.flatMap(operations).map(({ binding }) => binding)).toEqual([
      "SHARD_0",
      "SHARD_15",
    ]);
  });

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

describe("service binding entrypoint children", () => {
  const source = "splitch.evaluation-api.caller";
  const door = "splitch.control-plane-api.service-door";
  const first = `${door}.first`;
  const second = `${door}.second`;
  const flags = `${door}.routes-flags`;
  const apps = `${door}.routes-apps`;
  const elements: ModelSnapshot["elements"] = [
    { fqn: "splitch.evaluation-api", kind: "worker", metadata: {} },
    { fqn: source, kind: "component", metadata: {} },
    { fqn: door, kind: "entrypoint", metadata: { entrypoint: "Service" } },
    { fqn: first, kind: "component", metadata: { method: "first" } },
    { fqn: second, kind: "component", metadata: { method: "second" } },
    { fqn: flags, kind: "component", metadata: {} },
    { fqn: apps, kind: "component", metadata: {} },
  ];
  const model: ModelSnapshot = {
    elements,
    relationships: [],
    links: [],
    flows: [],
    journeys: [],
    scopedViews: [],
  };
  const edge = (target: string) => ({ source, target, kind: "rpc" as const, metadata: {} });

  function derive(call: string): Access[] {
    const main = resolve(workerApps["evaluation-api"], "fixture.ts");
    const program = sourceProgram(
      new Map([
        [
          main,
          `
      interface Fetcher { fetch(path: string): void; first(): void; second(): void }
      interface Env { SERVICE: Fetcher }
      declare const env: Env;
      ${call}
    `,
        ],
      ]),
    );
    const worker: DeployedWorker = {
      worker: "evaluation-api",
      script: "caller",
      main,
      bindings: [{ kind: "service", name: "SERVICE", script: "owner", entrypoint: "Service" }],
      hostnames: [],
      crons: [],
      queueConsumers: [],
    };
    const owner: DeployedWorker = {
      ...worker,
      worker: "control-plane-api",
      script: "owner",
      bindings: [],
    };
    const linked = {
      ...model,
      links: [{ owner: source, url: "", resolved: pathToFileURL(main).href }],
    };
    const result = deriveWorkerAccess(program, worker, [worker, owner], linked, d1Triggers([]));
    expect(result.problems).toEqual([]);
    return result.accesses;
  }

  it("derives each RPC method separately and reports a bare door or wrong method as stale", () => {
    const accesses = derive("env.SERVICE.first(); env.SERVICE.second();");
    expect(accesses.map(({ target }) => target)).toEqual([first, second]);
    expect(
      accessProblems({ ...model, relationships: [edge(first), edge(second)] }, accesses),
    ).toEqual([]);
    expect(
      accessProblems({ ...model, relationships: [edge(door), edge(second)] }, accesses),
    ).toEqual([
      expect.stringContaining(`Missing access: ${source} -[rpc]-> ${first}`),
      `Unexpected access: ${source} -[rpc]-> ${door}`,
    ]);
    expect(
      accessProblems({ ...model, relationships: [edge(second)] }, accesses.slice(0, 1)),
    ).toEqual([
      expect.stringContaining(`Missing access: ${source} -[rpc]-> ${first}`),
      `Unexpected access: ${source} -[rpc]-> ${second}`,
    ]);
  });

  it("folds fetch edges from route modules to their door in both directions", () => {
    const accesses = derive('env.SERVICE.fetch("/flags");');
    expect(accesses.map(({ target }) => target)).toEqual([door]);
    const draws = { ...model, relationships: [edge(flags), edge(apps), edge(first)] };
    expect(accessProblems(draws, accesses)).toEqual([
      `Unexpected access: ${source} -[rpc]-> ${first}`,
    ]);
    expect(accessProblems(draws, [])).toEqual(
      [flags, apps, first].map((target) => `Unexpected access: ${source} -[rpc]-> ${target}`),
    );
  });
});
