import { readFileSync } from "node:fs";
import ts from "typescript";
import { type ModelElement, metadataList, within } from "./model";

export interface ClientRegistry {
  scope: string;
  metadataKey: string;
  entries: Iterable<string>;
}

export function clientSurfaceProblems(
  { scope, metadataKey, entries }: ClientRegistry,
  elements: readonly ModelElement[],
): string[] {
  const registered = new Set(entries);
  const modeled = entriesByArea(scope, metadataKey, elements);
  const label = `${scope} (${metadataKey})`;
  return [
    ...[...registered]
      .filter((entry) => !modeled.has(entry))
      .map((entry) => `${label}: ${entry} has no modeled area`),
    ...[...modeled].flatMap(([entry, areas]) => areaProblems(label, registered, entry, areas)),
  ];
}

function entriesByArea(
  scope: string,
  metadataKey: string,
  elements: readonly ModelElement[],
): Map<string, string[]> {
  const modeled = new Map<string, string[]>();
  for (const element of elements) {
    if (element.kind !== "component" || !within(element.fqn, scope)) continue;
    for (const entry of metadataList(element.metadata, metadataKey)) {
      modeled.set(entry, [...(modeled.get(entry) ?? []), element.fqn]);
    }
  }
  return modeled;
}

function areaProblems(
  label: string,
  registered: ReadonlySet<string>,
  entry: string,
  areas: readonly string[],
): string[] {
  if (!registered.has(entry)) return [`${label}: ${entry} is absent from the registry`];
  if (areas.length > 1)
    return [`${label}: ${entry} appears in multiple areas: ${areas.join(", ")}`];
  return [];
}

/** Read route module imports without loading the UI or its Worker bindings. */
export function routeTreeEntries(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
  const prefix = "./routes/";
  const routes = source.statements
    .filter(ts.isImportDeclaration)
    .map(({ moduleSpecifier }) => moduleSpecifier)
    .filter(ts.isStringLiteral)
    .map(({ text }) => text)
    .filter((path) => path.startsWith(prefix))
    .map((path) => path.slice(prefix.length));
  if (!routes.includes("__root")) throw new Error(`${file}: route tree has no root route import`);
  return routes;
}
