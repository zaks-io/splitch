import { type ModelElement, type ModelSnapshot, parentOf, within } from "./model";

/**
 * Checks that callers reach an entrypoint's children, each child reaches its handler, and
 * the viewer opens scoped views for related entrypoints and elements with children.
 */
export function navigationProblems(model: ModelSnapshot): string[] {
  return [
    ...doorProblems(model),
    ...entrypointChildProblems(model),
    ...closedDoorProblems(model),
    ...drillDownProblems(model),
  ];
}

function childrenOf(elements: readonly ModelElement[], fqn: string): ModelElement[] {
  return elements.filter((element) => parentOf(element.fqn) === fqn);
}

/** A child identifies what the caller reaches inside an entrypoint. */
function routedDoors(model: ModelSnapshot): string[] {
  return model.elements
    .filter(({ kind, fqn }) => kind === "entrypoint" && childrenOf(model.elements, fqn).length > 0)
    .map(({ fqn }) => fqn);
}

function doorProblems(model: ModelSnapshot): string[] {
  const doors = new Set(routedDoors(model));
  const stop = (source: string, target: string) =>
    doors.has(target) ? target : doors.has(source) ? source : null;
  const relationships = model.relationships.flatMap(({ source, target }) => {
    const door = stop(source, target);
    return door ? [`${source} -> ${target}: stops at ${door}; point at one of its children`] : [];
  });
  const steps = [...model.flows, ...model.journeys].flatMap(({ id, steps }) =>
    steps.flatMap(({ source, target, label }) => {
      const door = stop(source, target);
      return door
        ? [`${id}: ${source} -> ${target} ("${label}") stops at ${door}; use one of its children`]
        : [];
    }),
  );
  return [...relationships, ...steps];
}

function entrypointChildProblems(model: ModelSnapshot): string[] {
  const kinds = new Map(model.elements.map(({ fqn, kind }) => [fqn, kind]));
  return routedDoors(model).flatMap((door) => {
    const worker = parentOf(door);
    const handled = (child: string) =>
      model.relationships.some(
        ({ source, target }) =>
          source === child &&
          within(target, worker) &&
          !within(target, door) &&
          kinds.get(parentOf(target)) !== "entrypoint" &&
          kinds.get(target) === "component",
      );
    return childrenOf(model.elements, door)
      .filter(({ fqn }) => !handled(fqn))
      .map(({ fqn }) => `${fqn}: reaches no component of ${worker}; relate it to its handler`);
  });
}

function closedDoorProblems(model: ModelSnapshot): string[] {
  const related = new Set(model.relationships.flatMap(({ source, target }) => [source, target]));
  const opens = new Set([...routedDoors(model), ...model.scopedViews.map(({ of }) => of)]);
  return model.elements
    .filter(({ fqn, kind }) => kind === "entrypoint" && related.has(fqn) && !opens.has(fqn))
    .map(({ fqn }) => `${fqn}: has relationships but no children or scoped view`);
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
