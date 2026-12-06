import { type ModelElement, type ModelSnapshot, within } from "./model";

/**
 * Checks that keep the diagrams navigable: a caller reaches the route that serves it rather than a
 * Worker's generic door, every route leads to the code that handles it, and every element with
 * children opens into a view of them.
 */
export function navigationProblems(model: ModelSnapshot): string[] {
  return [...doorProblems(model), ...routeProblems(model), ...drillDownProblems(model)];
}

const parentOf = (fqn: string) => fqn.slice(0, fqn.lastIndexOf("."));

function childrenOf(elements: readonly ModelElement[], fqn: string): ModelElement[] {
  return elements.filter((element) => parentOf(element.fqn) === fqn);
}

/** Entrypoints split into route modules; the door itself names no single route. */
function routedDoors(model: ModelSnapshot): string[] {
  return model.elements
    .filter(({ kind, fqn }) => kind === "entrypoint" && childrenOf(model.elements, fqn).length > 0)
    .map(({ fqn }) => fqn);
}

function doorProblems(model: ModelSnapshot): string[] {
  const doors = routedDoors(model);
  const outside = (door: string, other: string) => !within(other, parentOf(door));
  const stop = (source: string, target: string) =>
    doors.find(
      (door) =>
        (target === door && outside(door, source)) || (source === door && outside(door, target)),
    );
  const relationships = model.relationships.flatMap(({ source, target }) => {
    const door = stop(source, target);
    return door ? [`${source} -> ${target}: stops at ${door}; point at one of its routes`] : [];
  });
  const steps = [...model.flows, ...model.journeys].flatMap(({ id, steps }) =>
    steps.flatMap(({ source, target, label }) => {
      const door = stop(source, target);
      return door
        ? [`${id}: ${source} -> ${target} ("${label}") stops at ${door}; use one of its routes`]
        : [];
    }),
  );
  return [...relationships, ...steps];
}

function routeProblems(model: ModelSnapshot): string[] {
  return routedDoors(model)
    .flatMap((door) => childrenOf(model.elements, door))
    .filter(({ fqn }) => !model.relationships.some(({ source }) => source === fqn))
    .map(({ fqn }) => `${fqn}: route leads nowhere; relate it to the component that serves it`);
}

function drillDownProblems(model: ModelSnapshot): string[] {
  const scoped = new Set(model.viewScopes);
  return model.elements
    .filter(({ fqn }) => childrenOf(model.elements, fqn).length > 0 && !scoped.has(fqn))
    .map(({ fqn }) => `${fqn}: has children but no scoped view to open them`);
}
