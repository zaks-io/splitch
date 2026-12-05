import { type ModelSnapshot, within } from "./model";

export function d1WriterProblems(model: ModelSnapshot): string[] {
  const workers = model.elements.filter(({ kind }) => kind === "worker" || kind === "webapp");
  const writers = new Set(
    model.elements
      .filter(({ kind }) => kind === "component" || kind === "durableObject")
      .filter(({ fqn }) => workers.some((worker) => within(fqn, worker.fqn)))
      .map(({ fqn }) => fqn),
  );
  const written = new Set(
    model.relationships
      .filter(
        ({ kind, metadata, source }) =>
          kind === "writes" && metadata.binding === "DB" && writers.has(source),
      )
      .map(({ target }) => target),
  );
  return model.elements
    .filter(({ kind, fqn }) => kind === "table" && within(fqn, "splitch.d1") && !written.has(fqn))
    .map(({ fqn }) => `${fqn}: no writes relationship with binding DB from inside a Worker`);
}

export function demoReaperWriterProblems(
  model: ModelSnapshot,
  deleteOrder: readonly string[],
): string[] {
  const source = "splitch.control-plane-api.scheduled-jobs";
  const targets = new Set(
    model.relationships
      .filter(
        (edge) =>
          edge.source === source && edge.kind === "writes" && edge.metadata.binding === "DB",
      )
      .map(({ target }) => target),
  );
  const reapedTables = new Set(
    model.elements
      .filter(({ fqn, kind }) => kind === "table" && within(fqn, "splitch.d1") && targets.has(fqn))
      .map(({ metadata }) => metadata.table),
  );
  return deleteOrder
    .filter((table) => !reapedTables.has(table))
    .map((table) => `${source}: no writes relationship with binding DB to reaped table ${table}`);
}
