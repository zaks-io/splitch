import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import ts from "typescript";
import type { ApiRouteContract as Route } from "../../../contracts/src/openapi-route";
import { publicSurfaces } from "../../../contracts/src/route-contract";
import { routesSurfacedBy } from "../../../contracts/src/route-registry";
import { cell, counted, generatedHeader, identifier, markdown, quoted } from "../c4";
import { architectureDir } from "../workspace";
import { moduleTitle } from "./d1";
import type { Generator } from "./generator";
import { panelTable, type renderPanelViews } from "./panel-routes";

const registryPath = "packages/contracts/src/route-registry.ts";
const contractsDir = join(architectureDir, "../contracts/src");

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

export function apiSurfaces(): ApiSurface[] {
  const modules = routeDeclarations();
  return publicSurfaces.map((worker) => ({
    worker,
    modules: groupRoutes(routesSurfacedBy(worker), modules),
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
  render() {
    return [
      generatedHeader(registryPath),
      "model {",
      ...apiSurfaces().flatMap(({ worker, modules }) => [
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
  render() {
    return [
      generatedHeader(registryPath),
      'views "3 Components / API surfaces" {',
      ...apiSurfaces().flatMap(({ worker }) => [
        `  view ${identifier(worker)}-api-surface of ${publicDoor(worker)} {`,
        `    title ${quoted(`${moduleTitle(worker.replace(/-api$/, ""))} API routes`)}`,
        "    include *",
        "  }",
      ]),
      "}",
      "",
    ].join("\n");
  },
};

export interface BindingDoorModules {
  fqn: string;
  modules: RouteModule[];
  panelViews?: ReturnType<typeof renderPanelViews>;
}

export function bindingDoorModules(
  fqn: string,
  routes: readonly Route[],
  panelViews?: ReturnType<typeof renderPanelViews>,
): BindingDoorModules {
  return { fqn, modules: groupRoutes(routes, routeDeclarations()), panelViews };
}

export function bindingApiGenerator(doors: readonly BindingDoorModules[]): Generator {
  return {
    output: "model/data/binding-api.gen.c4",
    render: () =>
      [
        generatedHeader(`${registryPath}, production Wrangler bindings, and ${panelTable}`),
        "model {",
        ...doors.flatMap(({ fqn, modules, panelViews }) => [
          `  extend ${fqn} {`,
          ...modules.flatMap((module) => renderModule(module, fqn.split(".")[1] ?? "")),
          ...(panelViews ?? []),
          "  }",
        ]),
        "}",
        "",
      ].join("\n"),
  };
}
