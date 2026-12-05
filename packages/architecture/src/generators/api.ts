import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { cell, counted, generatedHeader, identifier, markdown, quoted } from "../c4";
import { architectureDir } from "../workspace";
import { moduleTitle } from "./d1";
import type { Generator } from "./generator";

const registryPath = "packages/contracts/src/route-registry.ts";
const contractsDir = join(architectureDir, "../contracts/src");

interface Route {
  operationId: string;
  owner: string;
  method: string;
  path: string;
  auth: string;
  permission?: string;
}

interface RouteModule {
  name: string;
  routes: Route[];
}

interface ApiSurface {
  worker: string;
  modules: RouteModule[];
}

/** Resolve the file that declares the contract, including contracts spread into another module. */
function routeDeclarations(): Map<string, string> {
  const modules = new Map<string, string>();
  const directory = join(contractsDir, "routes");
  const files = readdirSync(directory).filter((file) => /^routes-[^.]+\.ts$/.test(file));
  for (const file of files) {
    for (const operation of operationsIn(join(directory, file))) {
      if (modules.has(operation)) throw new Error(`Route ${operation} has two declarations`);
      modules.set(operation, basename(file, ".ts"));
    }
  }
  return modules;
}

function declaredOperation(node: ts.Node): string | undefined {
  if (!ts.isPropertyAssignment(node) || node.name.getText() !== "operationId") return;
  return ts.isStringLiteral(node.initializer) ? node.initializer.text : undefined;
}

function operationsIn(path: string): string[] {
  const source = ts.createSourceFile(
    path,
    readFileSync(path, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const operations: string[] = [];
  function visit(node: ts.Node) {
    const operation = declaredOperation(node);
    if (operation) operations.push(operation);
    ts.forEachChild(node, visit);
  }
  visit(source);
  return operations;
}

function groupRoutes(
  routes: readonly Route[],
  modules: ReadonlyMap<string, string>,
): RouteModule[] {
  const grouped = new Map<string, Route[]>();
  for (const route of routes) {
    const name = modules.get(route.operationId);
    if (!name) throw new Error(`Route ${route.operationId} has no routes-*.ts declaration`);
    const group = grouped.get(name) ?? [];
    group.push(route);
    grouped.set(name, group);
  }
  return [...grouped]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, routes]) => ({ name, routes }));
}

export async function apiSurfaces(): Promise<ApiSurface[]> {
  const contractUrl = (name: string) => pathToFileURL(join(contractsDir, name)).href;
  const [registry, contract]: [
    { routesSurfacedBy(worker: string): readonly Route[] },
    { publicSurfaces: readonly string[] },
  ] = await Promise.all([
    import(contractUrl("route-registry.ts")),
    import(contractUrl("route-contract.ts")),
  ]);
  const modules = routeDeclarations();
  return contract.publicSurfaces.map((worker) => ({
    worker,
    modules: groupRoutes(registry.routesSurfacedBy(worker), modules),
  }));
}

export function publicDoor(worker: string) {
  return `splitch.${identifier(worker)}.public-door`;
}

function renderModule({ name, routes }: RouteModule, worker: string) {
  const lines = [
    "| Method | Path | operationId | Credential and permission | Delegated to |",
    "| --- | --- | --- | --- | --- |",
    ...routes.map(({ method, path, operationId, auth, permission, owner }) => {
      const credential = permission ? `${auth} (${permission})` : auth;
      const delegation = owner === worker ? "" : owner;
      return `| ${[method, `\`${path}\``, operationId, credential, delegation].map(cell).join(" | ")} |`;
    }),
  ];
  return [
    `    ${identifier(name)} = component ${quoted(moduleTitle(name.replace(/^routes-/, "")))} {`,
    "      #generated",
    `      summary ${quoted(counted(routes.length, "operation"))}`,
    `      description ${markdown(lines, "      ")}`,
    `      metadata { operations [${routes.map(({ operationId }) => quoted(operationId)).join(", ")}] }`,
    `      link ../../../contracts/src/routes/${name}.ts "Route contracts"`,
    "    }",
  ];
}

export const apiGenerator: Generator = {
  output: "model/data/api.gen.c4",
  async render() {
    return [
      generatedHeader(registryPath),
      "model {",
      ...(await apiSurfaces()).flatMap(({ worker, modules }) => [
        `  extend ${publicDoor(worker)} {`,
        ...modules.flatMap((module) => renderModule(module, worker)),
        "  }",
      ]),
      "}",
      "",
    ].join("\n");
  },
};

export const apiViewsGenerator: Generator = {
  output: "model/views/data/api.gen.c4",
  async render() {
    return [
      generatedHeader(registryPath),
      'views "3 Components / API surfaces" {',
      ...(await apiSurfaces()).flatMap(({ worker }) => [
        `  view ${identifier(worker)}-api-surface of ${publicDoor(worker)} {`,
        `    title ${quoted(`${moduleTitle(worker.replace(/-api$/, ""))} API routes`)}`,
        `    include ${publicDoor(worker)}.*`,
        "  }",
      ]),
      "}",
      "",
    ].join("\n");
  },
};
