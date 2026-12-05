import { readFileSync } from "node:fs";
import ts from "typescript";
import {
  isRouteModule,
  type ModelElement,
  type ModelRelationship,
  metadataList,
  within,
} from "./model";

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

export interface CliCommand {
  path: readonly string[];
  operationId: string;
  alternateOperationIds?: readonly string[];
}

/**
 * Each CLI area reaches exactly the route modules its registered commands call, so a flow step from
 * a CLI area into a route module is backed only when a real command makes that call.
 */
export function cliRouteProblems(
  commands: readonly CliCommand[],
  elements: readonly ModelElement[],
  relationships: readonly Pick<ModelRelationship, "source" | "target">[],
): string[] {
  const areas = entriesByArea("splitch.cli", "commands", elements);
  const modules = operationModules(elements);
  const expected = new Set<string>();
  const problems: string[] = [];
  for (const command of commands) {
    const area = areas.get(command.path.join(" "))?.[0];
    if (!area) continue;
    for (const operation of [command.operationId, ...(command.alternateOperationIds ?? [])]) {
      const module = modules.get(operation);
      if (module) expected.add(`${area} -> ${module}`);
      else
        problems.push(
          `splitch ${command.path.join(" ")}: operation ${operation} is in no route module`,
        );
    }
  }
  const modeled = new Set(
    relationships
      .filter(({ source, target }) => within(source, "splitch.cli") && isRouteModule(target))
      .map(({ source, target }) => `${source} -> ${target}`),
  );
  return [
    ...problems,
    ...[...expected]
      .filter((pair) => !modeled.has(pair))
      .map(
        (pair) =>
          `${pair}: a CLI command calls this route module but the model draws no relationship`,
      ),
    ...[...modeled]
      .filter((pair) => !expected.has(pair))
      .map((pair) => `${pair}: no CLI command in this area calls this route module`),
  ];
}

/**
 * `splitch use` is a meta command outside the CLI registry. It resolves its App and Environment
 * selectors through `lookupResource`, so its operations are read from those call sites.
 */
export function useCommand(file: string): CliCommand {
  const source = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const operations = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "lookupResource"
    ) {
      const operation = node.arguments[1];
      if (operation === undefined || !ts.isStringLiteral(operation)) {
        throw new Error(`${file}: lookupResource must name its operation with a string literal`);
      }
      operations.add(operation.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  const [operationId, ...alternateOperationIds] = [...operations];
  if (operationId === undefined) throw new Error(`${file}: splitch use resolves no operation`);
  return { path: ["use"], operationId, alternateOperationIds };
}

function operationModules(elements: readonly ModelElement[]): Map<string, string> {
  return new Map(
    elements
      .filter(({ fqn }) => isRouteModule(fqn))
      .flatMap(({ fqn, metadata }) =>
        metadataList(metadata, "operations").map((operation) => [operation, fqn] as const),
      ),
  );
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
