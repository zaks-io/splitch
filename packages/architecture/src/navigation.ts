import { type ModelElement, type ModelSnapshot, within } from "./model";

/**
 * Checks that keep the diagrams navigable: a caller reaches the route that serves it rather than a
 * Worker's generic door, every route leads to a component of its Worker that handles it, and every
 * element with children opens into a view that shows them and its relationships.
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
  return routedDoors(model).flatMap((door) => {
    const worker = parentOf(door);
    const handled = (route: string) =>
      model.relationships.some(
        ({ source, target }) => source === route && within(target, worker) && !within(target, door),
      );
    return childrenOf(model.elements, door)
      .filter(({ fqn }) => !handled(fqn))
      .map(
        ({ fqn }) => `${fqn}: route reaches no component of ${worker}; relate it to its handler`,
      );
  });
}

function drillDownProblems(model: ModelSnapshot): string[] {
  return model.elements.flatMap(({ fqn }) => {
    const children = childrenOf(model.elements, fqn).map((child) => child.fqn);
    if (children.length === 0) return [];
    const views = model.scopedViews.filter((view) => view.of === fqn);
    if (views.length === 0) return [`${fqn}: has children but no scoped view to open them`];
    // A broad element may split its children across several views; together they must show all.
    const hidden = children.filter((child) => !views.some((view) => view.nodes.includes(child)));
    if (hidden.length > 0) return [`${fqn}: no scoped view shows ${hidden.join(", ")}`];
    const related = model.relationships.some(
      ({ source, target }) => source === fqn || target === fqn,
    );
    return related && views.every((view) => view.edges === 0)
      ? [`${fqn}: its scoped views draw none of its relationships`]
      : [];
  });
}
