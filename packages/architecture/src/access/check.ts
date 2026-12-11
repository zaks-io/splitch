import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { bindingTarget, containerOf } from "../conformance/bindings";
import type { DeployedWorker } from "../conformance/wrangler";
import { type ModelSnapshot, metadataValue, parentOf, within } from "../model";
import { repoRoot, workerApps } from "../workspace";
import { bindingOperations } from "./bindings";
import { d1Access } from "./d1";
import { expressionIndex } from "./expressions";
import {
  enclosingFunction,
  ownershipAttribution,
  reachesWorker,
  sourceError,
  sourceLocation,
  sourceOwners,
} from "./ownership";
import type { SourceProgram } from "./program";
import { type D1Triggers, d1Triggers, expandTriggers } from "./triggers";

type Store = "d1" | "kv" | "r2" | "queue" | "durableObject" | "service";

export interface Access {
  source: string;
  kind: "reads" | "writes" | "enqueues" | "rpc";
  target: string;
  store: Store;
  binding: string;
  location: string;
}

export function loadD1Triggers() {
  const directory = join(repoRoot, "packages/db/migrations");
  return d1Triggers(
    readdirSync(directory)
      .filter((file) => file.endsWith(".sql"))
      .sort()
      .map((file) => readFileSync(join(directory, file), "utf8")),
  );
}

type Operation = Omit<Access, "source" | "location">;

function recordAccesses(program: SourceProgram, scope: string, model: ModelSnapshot) {
  const owner = ownershipAttribution(sourceOwners(model), scope, program);
  const accesses = new Map<string, Access>();
  const problems = new Set<string>();
  const scans = new Map<string, number>();
  const failures = new Map<string, number>();
  function increment(counts: Map<string, number>, key: string) {
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return {
    add(access: Operation, site: ts.Node) {
      const attribution = owner(site);
      for (const error of attribution.errors)
        problems.add(`${scope}: ${error.message} (${access.kind} ${access.target})`);
      for (const source of attribution.owners) {
        const edge = { ...access, source, location: sourceLocation(site) };
        const key = accessKey(edge);
        if (!accesses.has(key)) accesses.set(key, edge);
      }
    },
    count(store: string) {
      increment(scans, store);
    },
    issue(error: unknown, site?: ts.Node) {
      const message = error instanceof Error ? error.message : String(error);
      const store = site ? "d1" : (/cannot resolve (\w+) binding/.exec(message)?.[1] ?? "target");
      increment(failures, store);
      const location = site ? ` (${sourceLocation(site)})` : "";
      problems.add(`${scope}: ${message}${location}`);
    },
    result: () => ({ accesses: [...accesses.values()], problems: [...problems], scans, failures }),
  };
}

function unusedFunction(call: ts.CallExpression, program: SourceProgram, main: string): boolean {
  const fn = enclosingFunction(call);
  if (!fn || !ts.isFunctionDeclaration(fn) || fn.getSourceFile().fileName === main) return false;
  const { calls, references } = program.uses(fn);
  return !calls.length && !references.length;
}

function scanBindings(
  program: SourceProgram,
  worker: DeployedWorker,
  workers: readonly DeployedWorker[],
  model: ModelSnapshot,
  output: ReturnType<typeof recordAccesses>,
  index: ReturnType<typeof expressionIndex>,
) {
  const { operations, forwarded } = bindingOperations(program, worker.bindings, index);
  const reachable = reachesWorker(program, workerApps[worker.worker]);
  const targets = new Map(
    worker.bindings.map((binding) => [
      binding.name,
      bindingTarget(worker, binding, workers, model),
    ]),
  );
  const detected = program.calls.filter(reachable).map((call) => ({
    call,
    result: detectCall(call),
  }));
  function detectCall(call: ts.CallExpression) {
    try {
      return operations(call);
    } catch (error) {
      if (unusedFunction(call, program, worker.main)) return [];
      return error instanceof Error ? error : new Error(String(error));
    }
  }
  const methods = new Map(
    model.elements.flatMap(({ fqn, metadata }) => {
      const method = metadataValue(metadata, "method");
      return method ? [[`${parentOf(fqn)}.${method}`, fqn] as const] : [];
    }),
  );
  function targetOf(name: string, site: ts.Node, method: string | null): string {
    const target = targets.get(name);
    if (!target || typeof target === "string") {
      throw sourceError(site, `${name}: ${target ?? "missing binding target"}`);
    }
    const door = target.element.fqn;
    return method ? (methods.get(`${door}.${method}`) ?? door) : door;
  }
  function record(call: ts.CallExpression, result: ReturnType<typeof operations> | Error) {
    if (forwarded(call)) return;
    if (result instanceof Error) throw result;
    for (const { binding, kind, site, store, method } of result) {
      output.count(store);
      const rpcMethod = store === "service" && method !== "fetch" ? method : null;
      output.add({ target: targetOf(binding, site, rpcMethod), binding, kind, store }, site);
    }
  }
  for (const { call, result } of detected) {
    try {
      record(call, result);
    } catch (error) {
      output.issue(error);
    }
  }
}

function scanD1(
  program: SourceProgram,
  worker: DeployedWorker,
  model: ModelSnapshot,
  triggers: D1Triggers,
  output: ReturnType<typeof recordAccesses>,
  index: ReturnType<typeof expressionIndex>,
) {
  const d1 = d1Access(program, undefined, index);
  const bindings = worker.bindings.filter(({ kind }) => kind === "d1");
  const tables = new Map(
    model.elements
      .filter(({ kind, fqn }) => kind === "table" && within(fqn, "splitch.d1"))
      .map((element) => [metadataValue(element.metadata, "table"), element.fqn]),
  );
  function d1Binding(call: ts.CallExpression): string {
    const [binding] = bindings;
    if (!binding || bindings.length !== 1)
      throw sourceError(call, "expected one production D1 binding");
    return binding.name;
  }
  function record(call: ts.CallExpression) {
    const facade = d1.facade(call);
    const accesses = facade ?? (d1.raw(call) ?? []).map((access) => ({ access, site: call }));
    if (!accesses.length) return;
    const binding = d1Binding(call);
    const expanded = accesses.flatMap(({ access, site }) =>
      expandTriggers(access, triggers).map(({ table, kind }) => ({ table, kind, site })),
    );
    for (const { table, kind, site } of expanded) {
      const target = tables.get(table);
      if (!target) throw sourceError(site, `no modeled D1 table named ${table}`);
      output.add({ target, kind, store: "d1", binding }, site);
    }
  }
  for (const call of program.calls) {
    if (d1.isRepo(call) || unusedFunction(call, program, worker.main)) continue;
    try {
      record(call);
    } catch (error) {
      output.issue(error, call);
    }
  }
}

export function deriveWorkerAccess(
  program: SourceProgram,
  worker: DeployedWorker,
  workers: readonly DeployedWorker[],
  model: ModelSnapshot,
  triggers: D1Triggers,
) {
  const output = recordAccesses(program, containerOf(worker), model);
  const index = expressionIndex(program);
  scanBindings(program, worker, workers, model, output, index);
  scanD1(program, worker, model, triggers, output, index);
  return output.result();
}

type Edge = Pick<ModelSnapshot["relationships"][number], "source" | "target" | "kind">;
const accessKey = ({ source, target, kind }: Edge) => `${source} -[${kind}]-> ${target}`;
const excluded = new Set(["calls", "references", "delivers", "feeds", "uses"]);

function routeDoors(model: ModelSnapshot): Map<string, string> {
  const doors = new Set(
    model.elements.filter(({ kind }) => kind === "entrypoint").map(({ fqn }) => fqn),
  );
  return new Map(
    model.elements.flatMap(({ fqn }) => {
      const parent = parentOf(fqn);
      return doors.has(parent) && fqn.startsWith(`${parent}.routes-`) ? [[fqn, parent]] : [];
    }),
  );
}

export function accessProblems(model: ModelSnapshot, accesses: readonly Access[]): string[] {
  const routes = routeDoors(model);
  const door = (fqn: string) => routes.get(fqn) ?? fqn;
  const key = (edge: Edge) =>
    accessKey({ ...edge, source: door(edge.source), target: door(edge.target) });
  const workers = model.elements.filter(({ kind }) => kind === "worker" || kind === "webapp");
  const parent = (element: string) => workers.find(({ fqn }) => within(element, fqn))?.fqn;
  const retained = model.elements.filter(({ tags }) => tags?.includes("retained"));
  const targets = new Map(
    model.elements
      .filter(
        ({ kind, fqn }) =>
          (within(fqn, "splitch") &&
            ["bucket", "queue", "durableObject", "kvNamespace", "entrypoint"].includes(kind)) ||
          (kind === "table" && within(fqn, "splitch.d1")),
      )
      .map(({ fqn, kind }) => [fqn, kind]),
  );
  const isRetained = (element: string) => retained.some(({ fqn }) => within(element, fqn));
  const relevant = accesses.filter(
    ({ source, target }) => !isRetained(source) && !isRetained(target),
  );
  const methods = new Set(
    model.elements.flatMap(({ fqn, metadata }) =>
      targets.get(parentOf(fqn)) === "entrypoint" && metadata.method !== undefined ? [fqn] : [],
    ),
  );
  const modeled = model.relationships.filter(({ source, target, kind }) => {
    const type = targets.get(door(target)) ?? (methods.has(target) ? "entrypoint" : undefined);
    if (
      !parent(source) ||
      !type ||
      isRetained(source) ||
      isRetained(target) ||
      (kind && excluded.has(kind))
    )
      return false;
    return type !== "entrypoint" || (kind === "rpc" && parent(source) !== parent(target));
  });
  const keys = (edges: readonly Edge[]) => new Set(edges.map(key));
  const available = keys(modeled);
  const derived = keys(relevant);

  return [
    ...relevant
      .filter((edge) => {
        if (
          edge.kind === "reads" &&
          (edge.store === "d1" || derived.has(key({ ...edge, kind: "writes" })))
        )
          return false;
        return (
          !available.has(key(edge)) &&
          !(edge.kind === "reads" && available.has(key({ ...edge, kind: "writes" })))
        );
      })
      .map((edge) => `Missing access: ${accessKey(edge)} (${edge.location})`),
    ...modeled
      .filter((edge) => !derived.has(key(edge)))
      .map((edge) => `Unexpected access: ${accessKey(edge)}`),
  ];
}
