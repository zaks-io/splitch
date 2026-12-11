import { type ModelSnapshot, metadataList, metadataValue, parentOf, within } from "../model";
import type { WorkerName } from "../workspace";
import { bindingProblems, containerOf } from "./bindings";
import type { CodeEntrypoint } from "./entrypoints";
import { consumerProblems, staleDeadLetterProblems, staleQueueProblems } from "./queues";
import type { DeployedWorker } from "./wrangler";

export interface ConformanceInputs {
  workers: DeployedWorker[];
  entrypoints: ReadonlyMap<WorkerName, CodeEntrypoint[]>;
  model: ModelSnapshot;
}

const sorted = (values: Iterable<string>) => [...new Set(values)].sort();
const show = (values: readonly string[]) => (values.length === 0 ? "none" : values.join(", "));

function differs(modeled: Iterable<string>, deployed: Iterable<string>): string | null {
  const left = sorted(modeled);
  const right = sorted(deployed);
  if (left.join("\n") === right.join("\n")) return null;
  return `model has ${show(left)}, production has ${show(right)}`;
}

function containerProblems(worker: DeployedWorker, model: ModelSnapshot): string[] {
  const scope = containerOf(worker);
  const container = model.elements.find((element) => element.fqn === scope);
  if (container === undefined) return [`no container element ${scope}`];
  const problems: string[] = [];
  const script = metadataValue(container.metadata, "script");
  if (script !== worker.script)
    problems.push(`metadata script is ${script}, production deploys ${worker.script}`);
  const hostnames = differs(metadataList(container.metadata, "hostname"), worker.hostnames);
  if (hostnames !== null) problems.push(`hostnames differ: ${hostnames}`);
  const modeledCrons = model.elements
    .filter((element) => within(element.fqn, scope))
    .flatMap((element) => metadataList(element.metadata, "cron"));
  const crons = differs(modeledCrons, worker.crons);
  if (crons !== null) problems.push(`crons differ: ${crons}`);
  return problems;
}

function modeledEntrypoints(scope: string, model: ModelSnapshot) {
  const entrypoints = new Map<string, string[]>();
  const problems: string[] = [];
  for (const element of model.elements) {
    if (!within(element.fqn, scope) || element.kind !== "entrypoint") continue;
    const name = metadataValue(element.metadata, "entrypoint");
    if (name === null) problems.push(`${element.fqn} has no metadata entrypoint`);
    else
      entrypoints.set(
        name,
        model.elements
          .filter(({ fqn }) => parentOf(fqn) === element.fqn)
          .flatMap(({ metadata }) => metadataList(metadata, "method")),
      );
  }
  return { entrypoints, problems };
}

function entrypointProblems(
  worker: DeployedWorker,
  code: readonly CodeEntrypoint[],
  model: ModelSnapshot,
): string[] {
  const { entrypoints, problems } = modeledEntrypoints(containerOf(worker), model);
  const names = differs(
    entrypoints.keys(),
    code.map((entrypoint) => entrypoint.name),
  );
  const methods = code.flatMap((entrypoint) => {
    const modeled = entrypoints.get(entrypoint.name);
    const difference = modeled === undefined ? null : differs(modeled, entrypoint.methods);
    return difference === null ? [] : [`${entrypoint.name} methods differ: ${difference}`];
  });
  return [...problems, ...(names === null ? [] : [`entrypoints differ: ${names}`]), ...methods];
}

/** One KV binding name must mean one production namespace, or a binding-keyed model would lie. */
function kvNamespaceProblems(workers: readonly DeployedWorker[]): string[] {
  const idsByName = new Map<string, Set<string>>();
  const namesById = new Map<string, Set<string>>();
  for (const binding of workers.flatMap((worker) => worker.bindings)) {
    if (binding.kind !== "kv") continue;
    idsByName.set(
      binding.name,
      (idsByName.get(binding.name) ?? new Set()).add(binding.namespaceId),
    );
    namesById.set(
      binding.namespaceId,
      (namesById.get(binding.namespaceId) ?? new Set()).add(binding.name),
    );
  }
  return [
    ...[...idsByName]
      .filter(([, ids]) => ids.size > 1)
      .map(([name]) => `KV binding ${name} points at more than one namespace`),
    ...[...namesById]
      .filter(([, names]) => names.size > 1)
      .map(([, names]) => `one KV namespace is bound as ${show(sorted(names))}`),
  ];
}

/** KV namespaces and containers the model draws must still exist in production. */
function staleElementProblems(workers: readonly DeployedWorker[], model: ModelSnapshot): string[] {
  const kv = new Set(
    workers.flatMap((worker) => worker.bindings.filter((b) => b.kind === "kv").map((b) => b.name)),
  );
  const containers = new Set(workers.map(containerOf));
  const staleKv = model.elements
    .filter((element) => element.kind === "kvNamespace")
    .filter((element) => !kv.has(metadataValue(element.metadata, "binding") ?? ""))
    .map(
      (element) =>
        `${element.fqn} models KV binding ${metadataValue(element.metadata, "binding")}, which no Worker binds`,
    );
  const staleContainers = model.elements
    .filter((element) => element.kind === "worker" || element.kind === "webapp")
    .filter((element) => element.fqn.startsWith("splitch.") && !containers.has(element.fqn))
    .map(
      (element) =>
        `${element.fqn} is not a deployed Worker in packages/architecture/src/workspace.ts`,
    );
  return [
    ...staleKv,
    ...staleContainers,
    ...staleQueueProblems(workers, model),
    ...staleDeadLetterProblems(workers, model),
  ];
}

export function conformanceProblems({ workers, entrypoints, model }: ConformanceInputs): string[] {
  const codeEntrypoints = (worker: DeployedWorker) => {
    const found = entrypoints.get(worker.worker);
    if (found === undefined) throw new Error(`no code entrypoints were read for ${worker.worker}`);
    return found;
  };
  return [
    ...workers.flatMap((worker) => [
      ...[
        ...containerProblems(worker, model),
        ...consumerProblems(worker, model),
        ...entrypointProblems(worker, codeEntrypoints(worker), model),
      ].map((problem) => `${worker.worker}: ${problem}`),
      ...bindingProblems(worker, workers, model),
    ]),
    ...kvNamespaceProblems(workers),
    ...staleElementProblems(workers, model),
  ];
}
