import { generatedHeader, identifier, quoted } from "../c4";
import { codeEntrypoints } from "../conformance/entrypoints";
import { loadDeployedWorkers } from "../conformance/wrangler";
import { metadataList, metadataValue, parentOf } from "../model";
import { bindingApiGenerator, bindingDoorModules, publicDoor } from "./api";
import { bindingRoutes } from "./binding-routes";
import type { Generator } from "./generator";
import type { GeneratorElement, GeneratorRelationship } from "./model";
import { panelRoutes, renderPanelViews } from "./panel-routes";

const controlPlane = "splitch.control-plane-api";

function doorFor(elements: readonly GeneratorElement[], worker: string, entrypoint: string) {
  const doors = elements.filter(
    ({ kind, fqn, metadata }) =>
      kind === "entrypoint" &&
      parentOf(fqn) === `splitch.${worker}` &&
      metadataValue(metadata, "entrypoint") === entrypoint,
  );
  if (doors.length !== 1 || !doors[0]) {
    throw new Error(
      `${worker}.${entrypoint}: expected one modeled entrypoint, found ${doors.length}`,
    );
  }
  return doors[0];
}

function rpcGenerator(doors: readonly { door: GeneratorElement; methods: string[] }[]): Generator {
  return {
    output: "model/data/rpc.gen.c4",
    render: () =>
      [
        generatedHeader("the production WorkerEntrypoint classes"),
        "model {",
        ...doors.flatMap(({ door, methods }) => [
          `  extend ${door.fqn} {`,
          ...methods.flatMap((method) => [
            `    ${identifier(method)} = component ${quoted(method)} {`,
            "      #generated",
            `      metadata { method ${quoted(method)} }`,
            "    }",
          ]),
          "  }",
        ]),
        "}",
        "",
      ].join("\n"),
  };
}

function bindingViewsGenerator(doors: readonly GeneratorElement[]): Generator {
  return {
    output: "model/views/data/binding-api.gen.c4",
    render: () =>
      [
        generatedHeader("the modeled service binding entrypoints"),
        'views "3 Components / API surfaces" {',
        ...doors.flatMap(({ fqn, title }) => [
          `  view ${fqn.split(".").slice(1).join("-")} of ${fqn} {`,
          `    title ${quoted(`${title} (${fqn.split(".")[1]})`)}`,
          "    include *",
          "  }",
        ]),
        "}",
        "",
      ].join("\n"),
  };
}

function renderRelationship({ source, target, kind, title, metadata }: GeneratorRelationship) {
  const arrow = kind ? `-[${identifier(kind)}]->` : "->";
  const line = `  ${source} ${arrow} ${target}${title ? ` ${quoted(title)}` : ""}`;
  const entries = Object.entries(metadata);
  if (entries.length === 0) return [line];
  return [
    `${line} {`,
    "    metadata {",
    ...entries.map(
      ([key, value]) =>
        `      ${identifier(key)} ${typeof value === "string" ? quoted(value) : `[${value.map(quoted).join(", ")}]`}`,
    ),
    "    }",
    "  }",
  ];
}

function sharedHandlers(
  doors: readonly ReturnType<typeof bindingDoorModules>[],
  relationships: readonly GeneratorRelationship[],
  elements: readonly GeneratorElement[],
): Generator {
  const publicApi = publicDoor("control-plane-api");
  const components = new Set(
    elements
      .filter(({ fqn, kind }) => kind === "component" && parentOf(fqn) === controlPlane)
      .map(({ fqn }) => fqn),
  );
  return {
    output: "model/data/binding-handlers.gen.c4",
    render: () =>
      [
        generatedHeader("the Control Plane public route module relationships"),
        "model {",
        ...doors.flatMap(({ fqn, modules }) =>
          modules.flatMap(({ name, routes }) => {
            const operations = new Set<string>(routes.map(({ operationId }) => operationId));
            return relationships
              .filter(({ source, target, metadata }) => {
                const served = metadataList(metadata, "operations");
                return (
                  source === `${publicApi}.${name}` &&
                  components.has(target) &&
                  (served.length === 0 || served.some((operation) => operations.has(operation)))
                );
              })
              .flatMap((edge) => renderRelationship({ ...edge, source: `${fqn}.${name}` }));
          }),
        ),
        "}",
        "",
      ].join("\n"),
  };
}

export function entrypointGenerators(
  elements: readonly GeneratorElement[],
  relationships: readonly GeneratorRelationship[],
): Generator[] {
  const workers = loadDeployedWorkers();
  const code = codeEntrypoints(new Map(workers.map(({ worker, main }) => [worker, main])));
  const rpc = [...code].flatMap(([worker, entrypoints]) =>
    entrypoints
      .filter(({ methods }) => methods.length > 0)
      .map(({ name, methods }) => ({
        door: doorFor(elements, worker, name),
        methods,
      })),
  );
  const panel = panelRoutes();
  const panelDoor = doorFor(elements, "control-plane-api", "SignedControlPanelEntrypoint");
  const http = bindingRoutes(workers).map(({ worker, entrypoint, routes }) => ({
    door: doorFor(elements, worker, entrypoint),
    routes,
  }));
  const panelModules = bindingDoorModules(
    panelDoor.fqn,
    panel.routes,
    renderPanelViews(panel.views),
  );
  const modules = [
    ...http.map(({ door, routes }) => bindingDoorModules(door.fqn, routes)),
    panelModules,
  ];
  const scoped = new Set([
    ...http.map(({ door }) => door),
    ...rpc.map(({ door }) => door),
    panelDoor,
  ]);
  const shared = modules.filter(
    ({ fqn }) => fqn === panelDoor.fqn || fqn === `${controlPlane}.mcp-door`,
  );
  return [
    bindingApiGenerator(modules),
    sharedHandlers(shared, relationships, elements),
    rpcGenerator(rpc),
    bindingViewsGenerator([...scoped]),
  ];
}
