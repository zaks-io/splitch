import { generatedHeader, identifier, quoted } from "../c4";
import { containerOf } from "../conformance/bindings";
import { type Binding, type DeployedWorker, loadWorkerTargets } from "../conformance/wrangler";
import { type Metadata, metadataValue } from "../model";
import type { Generator } from "./generator";
import type { GeneratorElement } from "./model";

type StorageBinding = Extract<Binding, { kind: "d1" | "kv" | "r2" }>;
type QueueBinding = Extract<Binding, { kind: "queue" }>;

interface Instance {
  element: GeneratorElement;
  metadata: Metadata;
  title?: string;
}

function unique<T>(matches: readonly T[], label: string): T {
  const [match] = matches;
  if (matches.length !== 1 || match === undefined) {
    throw new Error(`${label}: expected one match, found ${matches.length}`);
  }
  return match;
}

function productionBinding<B extends StorageBinding | QueueBinding>(
  binding: B,
  worker: DeployedWorker,
  production: readonly DeployedWorker[],
  target: string,
): B {
  if (target === "production") return binding;
  return unique(
    production
      .find((candidate) => candidate.worker === worker.worker)
      ?.bindings.filter(
        (candidate): candidate is B =>
          candidate.kind === binding.kind && candidate.name === binding.name,
      ) ?? [],
    `${target} ${worker.worker} binding ${binding.name} in production config`,
  );
}

export function storageInstance(
  binding: StorageBinding,
  worker: DeployedWorker,
  production: readonly DeployedWorker[],
  target: string,
  elements: readonly GeneratorElement[],
): Instance {
  const source =
    binding.kind === "kv" ? binding : productionBinding(binding, worker, production, target);
  const [key, value] =
    source.kind === "kv"
      ? ["binding", source.name]
      : source.kind === "d1"
        ? ["database", source.database]
        : ["bucket", source.bucket];
  const element = unique(
    elements.filter(
      ({ kind, metadata }) =>
        (source.kind !== "kv" || kind === "kvNamespace") && metadataValue(metadata, key) === value,
    ),
    `${target} ${worker.worker} binding ${binding.name} for ${value} in logical model`,
  );
  const deployed =
    binding.kind === "kv"
      ? binding.name
      : binding.kind === "d1"
        ? binding.database
        : binding.bucket;
  return { element, metadata: { [key]: deployed } };
}

interface QueueOrigin {
  queue: string;
  productionName: string;
  source: string;
}

function consumerQueues(
  target: string,
  worker: DeployedWorker,
  production: DeployedWorker | undefined,
  producers: ReadonlyMap<string, QueueOrigin>,
): QueueOrigin[] {
  return worker.queueConsumers.flatMap(({ queue, deadLetterQueue }) => {
    const productionName = target === "production" ? queue : producers.get(queue)?.productionName;
    if (productionName === undefined) {
      throw new Error(`${target} ${worker.worker} queue ${queue} has no mapped producer binding`);
    }
    const origin = { queue, productionName, source: `${worker.worker} consumer ${queue}` };
    if (deadLetterQueue === null) return [origin];
    const productionDeadLetter =
      target === "production"
        ? deadLetterQueue
        : production?.queueConsumers.find((consumer) => consumer.queue === productionName)
            ?.deadLetterQueue;
    if (!productionDeadLetter) {
      throw new Error(
        `${target} ${worker.worker} dead_letter_queue ${deadLetterQueue} has no production consumer mapping`,
      );
    }
    return [
      origin,
      {
        queue: deadLetterQueue,
        productionName: productionDeadLetter,
        source: `${worker.worker} dead_letter_queue ${deadLetterQueue}`,
      },
    ];
  });
}

function recordQueue(queues: Map<string, QueueOrigin>, origin: QueueOrigin, target: string): void {
  const { queue, productionName, source } = origin;
  const previous = queues.get(queue);
  if (previous === undefined) queues.set(queue, origin);
  else if (previous.productionName !== productionName) {
    throw new Error(
      `${target} ${source}: ${queue} maps to both ${previous.productionName} and ${productionName}`,
    );
  }
}

function queueInstances(
  target: string,
  workers: readonly DeployedWorker[],
  production: readonly DeployedWorker[],
  elements: readonly GeneratorElement[],
): Instance[] {
  const producers = new Map<string, QueueOrigin>();
  for (const worker of workers) {
    for (const binding of worker.bindings) {
      if (binding.kind !== "queue") continue;
      const prodBinding = productionBinding(binding, worker, production, target);
      recordQueue(
        producers,
        {
          queue: binding.queue,
          productionName: prodBinding.queue,
          source: `${worker.worker} binding ${binding.name}`,
        },
        target,
      );
    }
  }
  const queues = new Map(producers);
  for (const worker of workers) {
    const prodWorker = production.find((candidate) => candidate.worker === worker.worker);
    for (const origin of consumerQueues(target, worker, prodWorker, producers)) {
      recordQueue(queues, origin, target);
    }
  }
  return [...queues.values()].map(({ queue, productionName, source }) => ({
    element: unique(
      elements.filter(({ metadata }) => metadataValue(metadata, "queue") === productionName),
      `${target} ${source}: queue ${queue} (${productionName} in production) in logical model`,
    ),
    metadata: { queue },
  }));
}

function workerInstance(
  target: string,
  worker: DeployedWorker,
  elements: readonly GeneratorElement[],
): Instance {
  const fqn = containerOf(worker);
  const element = unique(
    elements.filter((element) => element.fqn === fqn),
    `${target} Worker ${worker.worker} container ${fqn}`,
  );
  const hostnames = [...worker.hostnames].sort();
  const [hostname] = hostnames;
  return {
    element,
    metadata: {
      script: worker.script,
      ...(hostname === undefined
        ? {}
        : { hostname: hostnames.length === 1 ? hostname : hostnames }),
    },
    ...(hostnames.length === 0 ? {} : { title: `${element.title} (${hostnames.join(", ")})` }),
  };
}

function renderGroup(target: string, group: string, instances: readonly Instance[]): string[] {
  const contents = new Map<string, string>();
  for (const { element, metadata, title } of instances) {
    const fqn = element.fqn;
    const id = identifier(fqn.slice(fqn.lastIndexOf(".") + 1));
    const fields = Object.entries(metadata).map(
      ([key, value]) =>
        `${key} ${typeof value === "string" ? quoted(value) : `[${value.map(quoted).join(", ")}]`}`,
    );
    const lines = [`    ${id} = instanceOf ${fqn} {`];
    if (title !== undefined) lines.push(`      title ${quoted(title)}`);
    if (fields.length === 1) lines.push(`      metadata { ${fields[0]} }`);
    else lines.push("      metadata {", ...fields.map((field) => `        ${field}`), "      }");
    lines.push("    }");
    const rendered = lines.join("\n");
    const previous = contents.get(id);
    if (previous !== undefined && previous !== rendered) {
      throw new Error(`${target}.cloudflare.${group}.${id}: conflicting deployment instances`);
    }
    contents.set(id, rendered);
  }
  if (contents.size === 0) return [];
  return [
    `  extend ${target}.cloudflare.${group} {`,
    ...[...contents].sort(([a], [b]) => a.localeCompare(b)).map(([, rendered]) => rendered),
    "  }",
  ];
}

export function deploymentGenerators(elements: readonly GeneratorElement[]): Generator[] {
  const targets = new Map<string, DeployedWorker[]>();
  for (const worker of loadWorkerTargets()) {
    const group = targets.get(worker.target) ?? [];
    group.push(worker);
    targets.set(worker.target, group);
  }
  const production = targets.get("production");
  if (production === undefined) throw new Error("Wrangler configs have no production target");
  return [...targets]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([target, workers]) => ({
      output: `model/deployment/${identifier(target)}.gen.c4`,
      render() {
        const storage = workers.flatMap((worker) =>
          worker.bindings
            .filter(
              (binding) => binding.kind === "d1" || binding.kind === "kv" || binding.kind === "r2",
            )
            .map((binding) => storageInstance(binding, worker, production, target, elements)),
        );
        return [
          generatedHeader("the Worker Wrangler configurations"),
          "deployment {",
          [
            renderGroup(
              target,
              "workers",
              workers.map((worker) => workerInstance(target, worker, elements)),
            ),
            renderGroup(target, "storage", storage),
            renderGroup(target, "queues", queueInstances(target, workers, production, elements)),
          ]
            .filter((group) => group.length > 0)
            .map((group) => group.join("\n"))
            .join("\n\n"),
          "}",
          "",
        ].join("\n");
      },
    }));
}
