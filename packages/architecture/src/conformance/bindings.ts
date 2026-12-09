import {
  type ModelElement,
  type ModelRelationship,
  type ModelSnapshot,
  metadataValue,
  within,
} from "../model";
import type { Binding, DeployedWorker } from "./wrangler";

export const containerOf = (worker: DeployedWorker) => `splitch.${worker.worker}`;

const bindingOf = (owner: { metadata: ModelElement["metadata"] }) =>
  metadataValue(owner.metadata, "binding");

const arrow = (relationship: ModelRelationship) =>
  `${relationship.source} -> ${relationship.target}`;

/**
 * Where a binding must land in the model. Owned bindings (the Worker's own Durable Objects, rate
 * limiters, and static assets) are elements inside the Worker that carry the binding name. The rest
 * are relationships from inside the Worker to a store or another Worker's element.
 */
interface Target {
  element: ModelElement;
  owned: boolean;
  /** Relationships may point at a child of the element, such as one D1 table. */
  nested: boolean;
}

function findTarget(
  model: ModelSnapshot,
  matches: (element: ModelElement) => boolean,
  description: string,
  shape: Omit<Target, "element">,
): Target | string {
  const found = model.elements.filter(matches);
  if (found.length === 1 && found[0] !== undefined) return { element: found[0], ...shape };
  if (found.length === 0) return `the model has no ${description}`;
  return `${description} is ambiguous: ${found.map((element) => element.fqn).join(", ")}`;
}

export function bindingTarget(
  worker: DeployedWorker,
  binding: Binding,
  workers: readonly DeployedWorker[],
  model: ModelSnapshot,
): Target | string {
  const scope = containerOf(worker);
  const external = { owned: false, nested: false };
  const owned = { owned: true, nested: false };
  const ownedElement = (kind: string) =>
    findTarget(
      model,
      (element) =>
        within(element.fqn, scope) && element.kind === kind && bindingOf(element) === binding.name,
      `${kind} element inside ${scope} with metadata binding "${binding.name}"`,
      owned,
    );
  const ownerOf = (script: string) => workers.find((candidate) => candidate.script === script);
  switch (binding.kind) {
    case "kv":
      return findTarget(
        model,
        (element) => element.kind === "kvNamespace" && bindingOf(element) === binding.name,
        `kvNamespace element with metadata binding "${binding.name}"`,
        external,
      );
    case "d1":
      return findTarget(
        model,
        (element) => metadataValue(element.metadata, "database") === binding.database,
        `element with metadata database "${binding.database}"`,
        { owned: false, nested: true },
      );
    case "r2":
      return findTarget(
        model,
        (element) => metadataValue(element.metadata, "bucket") === binding.bucket,
        `element with metadata bucket "${binding.bucket}"`,
        { owned: false, nested: true },
      );
    case "queue":
      return findTarget(
        model,
        (element) => metadataValue(element.metadata, "queue") === binding.queue,
        `element with metadata queue "${binding.queue}"`,
        external,
      );
    case "durableObject": {
      const owner = binding.script === null ? worker : ownerOf(binding.script);
      if (owner === undefined) return `script ${binding.script} is not one of the modeled Workers`;
      return findTarget(
        model,
        (element) =>
          within(element.fqn, containerOf(owner)) &&
          element.kind === "durableObject" &&
          metadataValue(element.metadata, "class") === binding.className,
        `durableObject element inside ${containerOf(owner)} with metadata class "${binding.className}"`,
        owner === worker ? owned : external,
      );
    }
    case "service": {
      const owner = ownerOf(binding.script);
      if (owner === undefined) return `script ${binding.script} is not one of the modeled Workers`;
      return findTarget(
        model,
        (element) =>
          within(element.fqn, containerOf(owner)) &&
          element.kind === "entrypoint" &&
          metadataValue(element.metadata, "entrypoint") === binding.entrypoint,
        `entrypoint element inside ${containerOf(owner)} with metadata entrypoint "${binding.entrypoint}"`,
        { ...external, nested: true },
      );
    }
    case "rateLimiter":
      return ownedElement("rateLimiter");
    case "assets":
      return ownedElement("staticAssets");
  }
}

function elementPlacementProblems(
  binding: Binding,
  target: Target,
  elements: readonly ModelElement[],
): string[] {
  const expected = target.element.fqn;
  if (!target.owned) {
    return elements.map(
      (element) =>
        `${element.fqn} carries binding ${binding.name}; a ${binding.kind} binding is a relationship to ${expected}`,
    );
  }
  const missing = elements.some((element) => element.fqn === expected)
    ? []
    : [`${expected} must carry metadata binding "${binding.name}"`];
  const misplaced = elements
    .filter((element) => element.fqn !== expected)
    .map(
      (element) => `${element.fqn} carries binding ${binding.name}, which belongs to ${expected}`,
    );
  return [...missing, ...misplaced];
}

function relationshipPlacementProblems(
  binding: Binding,
  target: Target,
  relationships: readonly ModelRelationship[],
): string[] {
  const expected = target.element.fqn;
  const lands = (relationship: ModelRelationship) =>
    target.nested ? within(relationship.target, expected) : relationship.target === expected;
  return relationships
    .filter((relationship) => !lands(relationship))
    .map(
      (relationship) =>
        `${arrow(relationship)} carries binding ${binding.name} but must point at ${expected}`,
    );
}

interface BindingUses {
  elements: ModelElement[];
  relationships: ModelRelationship[];
}

function usesInside(scope: string, model: ModelSnapshot): BindingUses {
  return {
    elements: model.elements.filter(
      (element) => within(element.fqn, scope) && bindingOf(element) !== null,
    ),
    relationships: model.relationships.filter(
      (relationship) => within(relationship.source, scope) && bindingOf(relationship) !== null,
    ),
  };
}

function drawnBindingProblems(
  worker: DeployedWorker,
  binding: Binding,
  uses: BindingUses,
  context: { workers: readonly DeployedWorker[]; model: ModelSnapshot },
): string[] {
  const elements = uses.elements.filter((element) => bindingOf(element) === binding.name);
  const relationships = uses.relationships.filter(
    (relationship) => bindingOf(relationship) === binding.name,
  );
  if (elements.length === 0 && relationships.length === 0) {
    return [
      `binding ${binding.name} (${binding.kind}) is not modeled: add metadata { binding "${binding.name}" } ` +
        `to an element or relationship inside ${containerOf(worker)}`,
    ];
  }
  const target = bindingTarget(worker, binding, context.workers, context.model);
  if (typeof target === "string") return [`binding ${binding.name}: ${target}`];
  return [
    ...elementPlacementProblems(binding, target, elements),
    ...relationshipPlacementProblems(binding, target, relationships),
  ];
}

function undeployedBindingProblems(worker: DeployedWorker, uses: BindingUses): string[] {
  const configured = new Set(worker.bindings.map((binding) => binding.name));
  const stale = (owner: { metadata: ModelElement["metadata"] }) =>
    !configured.has(bindingOf(owner) ?? "");
  return [
    ...uses.elements
      .filter(stale)
      .map(
        (element) =>
          `${element.fqn} names binding ${bindingOf(element)}, which production does not bind`,
      ),
    ...uses.relationships
      .filter(stale)
      .map(
        (relationship) =>
          `${arrow(relationship)} names binding ${bindingOf(relationship)}, which production does not bind`,
      ),
  ];
}

/** Every production binding is drawn, lands on the right element, and nothing extra is drawn. */
export function bindingProblems(
  worker: DeployedWorker,
  workers: readonly DeployedWorker[],
  model: ModelSnapshot,
): string[] {
  const scope = containerOf(worker);
  const uses = usesInside(scope, model);
  const unbound = model.elements
    .filter(
      (element) =>
        within(element.fqn, scope) &&
        element.kind === "durableObject" &&
        bindingOf(element) === null,
    )
    .map((element) => `${element.fqn} is a Durable Object without metadata binding`);
  return [
    ...worker.bindings.flatMap((binding) =>
      drawnBindingProblems(worker, binding, uses, { workers, model }),
    ),
    ...undeployedBindingProblems(worker, uses),
    ...unbound,
  ].map((problem) => `${worker.worker}: ${problem}`);
}
