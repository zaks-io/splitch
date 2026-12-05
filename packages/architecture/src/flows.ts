import {
  type ModelElement,
  type ModelFlowStep,
  type ModelSnapshot,
  metadataList,
  within,
} from "./model";

const storeKinds: Readonly<Record<string, string>> = {
  queue: "queue",
  durableObject: "Durable Object",
  kvNamespace: "KV namespace",
  bucket: "R2 bucket",
};

function isWorker({ kind }: ModelElement): boolean {
  return kind === "worker" || kind === "webapp";
}

function accessTargets(model: ModelSnapshot): Set<string> {
  const workspace = "splitch.tinybird";
  const workers = model.elements.filter(isWorker);
  return new Set(
    model.relationships
      .filter(
        ({ source, target, kind }) =>
          within(target, workspace) &&
          (kind === "reads" || kind === "writes" || kind === "calls") &&
          workers.some(({ fqn }) => within(source, fqn)),
      )
      .flatMap(({ metadata, target }) =>
        target === workspace
          ? metadataList(metadata, "datasources").map((name) => `${workspace}.${name}`)
          : [target],
      ),
  );
}

function requiredCoverage(element: ModelElement, tinybird: Set<string>): string[] {
  const { fqn, kind, metadata } = element;
  const categories: string[] = [];
  if (isWorker(element)) categories.push("Worker");
  if (metadata.cron !== undefined) categories.push("cron element");
  if (storeKinds[kind]) categories.push(storeKinds[kind]);
  if (kind === "dataDomain" && within(fqn, "splitch.d1")) categories.push("D1 data domain");
  if ((kind === "datasource" || kind === "pipe") && tinybird.has(fqn)) {
    categories.push("Tinybird access target");
  }
  if (/^splitch\.(control-plane-api|evaluation-api)\.public-door\.routes-[^.]+$/.test(fqn)) {
    categories.push("API route module");
  }
  return categories;
}

function methodProblems(element: ModelElement, incoming: readonly ModelFlowStep[]): string[] {
  if (element.kind !== "entrypoint") return [];
  return metadataList(element.metadata, "methods")
    .filter((method) => !incoming.some(({ label }) => label.split(/[^\w$]+/).includes(method)))
    .map((method) => `${element.fqn}.${method}: RPC method has no incoming step in 5 Flows`);
}

function coverageProblems(model: ModelSnapshot): string[] {
  const steps = model.flows.flatMap(({ steps }) => steps);
  const participants = new Set(steps.flatMap(({ source, target }) => [source, target]));
  const tinybird = accessTargets(model);
  return model.elements.flatMap((element) => {
    const categories = requiredCoverage(element, tinybird);
    const incoming = steps.filter(({ target, response }) => target === element.fqn && !response);
    const missing = [...participants].some((participant) => within(participant, element.fqn))
      ? []
      : categories.map((category) => `${element.fqn}: ${category} has no step in 5 Flows`);
    return [...missing, ...methodProblems(element, incoming)];
  });
}

function sameBranch(first: string, second: string): boolean {
  return within(first, second) || within(second, first);
}

function relationshipProblems(model: ModelSnapshot): string[] {
  return model.flows.flatMap(({ id, steps }) =>
    steps
      .filter(
        ({ source, target, response }) =>
          !response &&
          !model.relationships.some(
            (relationship) =>
              sameBranch(source, relationship.source) && sameBranch(target, relationship.target),
          ),
      )
      .map(
        ({ source, target, label }) =>
          `${id}: ${source} -> ${target} ("${label}") has no model relationship`,
      ),
  );
}

export function flowProblems(model: ModelSnapshot): string[] {
  return [...coverageProblems(model), ...relationshipProblems(model)];
}
