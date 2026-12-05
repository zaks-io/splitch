import {
  isRouteModule,
  type ModelElement,
  type ModelFlowStep,
  type ModelRelationship,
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

const tinybirdWorkspace = "splitch.tinybird";

function accessTargets(model: ModelSnapshot): Set<string> {
  const workspace = tinybirdWorkspace;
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
  // A retained element is kept only until its removal migration ships; no runtime path reaches it.
  if (element.tags?.includes("retained")) return [];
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

function jobProblems(element: ModelElement, steps: readonly ModelFlowStep[]): string[] {
  const jobs = metadataList(element.metadata, "jobs");
  if (jobs.length === 0) return [];
  const outgoing = steps.filter(({ source, response }) => source === element.fqn && !response);
  return jobs
    .filter((job) => {
      const callee = job.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const name = new RegExp(String.raw`(?<![\w$.])${callee}(?![\w$]|\.[\w$])`);
      return !outgoing.some(({ label }) => name.test(label));
    })
    .map((job) => `${element.fqn}.${job}: scheduled job has no outgoing step in 5 Flows`);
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
    return [...missing, ...methodProblems(element, incoming), ...jobProblems(element, steps)];
  });
}

/**
 * A relationship backs a step when it sits at the step's level or inside both ends. Route modules
 * are generated partitions of their door, so the door's own relationships also carry their
 * outgoing steps; a sibling route module's relationships never do.
 */
function backs(
  relationship: Pick<ModelRelationship, "source" | "target">,
  { source, target }: Pick<ModelFlowStep, "source" | "target">,
): boolean {
  if (!within(relationship.target, target)) return false;
  if (within(relationship.source, source)) return true;
  return isRouteModule(source) && relationship.source === source.slice(0, source.lastIndexOf("."));
}

/** Tinybird deletion jobs target the workspace and name the datasources they delete in metadata. */
function backingRelationships(
  model: ModelSnapshot,
): Pick<ModelRelationship, "source" | "target">[] {
  return model.relationships.flatMap((relationship) => [
    relationship,
    ...(relationship.target === tinybirdWorkspace
      ? metadataList(relationship.metadata, "datasources").map((name) => ({
          source: relationship.source,
          target: `${tinybirdWorkspace}.${name}`,
        }))
      : []),
  ]);
}

/**
 * A forward step needs a relationship at its own level or nested inside both of its ends, the
 * way LikeC4 derives implied relationships. A relationship to a container never backs a step
 * into one of its children: the model would not say which child is reached.
 */
function relationshipProblems(model: ModelSnapshot): string[] {
  const relationships = backingRelationships(model);
  return model.flows.flatMap(({ id, steps }) =>
    steps
      .filter(
        (step) =>
          !step.response && !relationships.some((relationship) => backs(relationship, step)),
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
