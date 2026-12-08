import { registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { tsImport } from "tsx/esm/api";
import { generatedHeader, quoted } from "../c4";
import { cliCommands } from "../cli-operations";
import { routeTreeEntries } from "../client-surfaces";
import { isRouteModule, type ModelElement, metadataList, within } from "../model";
import { repoRoot, workerApps } from "../workspace";
import type { Generator } from "./generator";

interface Entry {
  name: string;
  operations?: readonly string[];
}

interface Area {
  fqn: string;
  exact: readonly string[];
  modules: readonly string[];
  prefixes: readonly string[];
  entries: string[];
}

interface Surface {
  scope: string;
  metadataKey: string;
  explicitKey: string;
  entries: readonly Entry[];
}

function matchingAreas(entry: Entry, areas: readonly Area[], modules: ReadonlySet<string>): Area[] {
  const exact = areas.filter((area) => area.exact.includes(entry.name));
  if (exact.length > 0) return exact;
  if (entry.operations !== undefined) {
    return areas.filter((area) => area.modules.some((module) => modules.has(module)));
  }
  const prefixes = areas.flatMap((area) =>
    area.prefixes
      .filter((prefix) => entry.name === prefix || entry.name.startsWith(`${prefix}.`))
      .map((prefix) => ({ area, length: prefix.length })),
  );
  const longest = Math.max(...prefixes.map(({ length }) => length));
  return [...new Set(prefixes.filter(({ length }) => length === longest).map(({ area }) => area))];
}

export function clientAreaMembership(
  surface: Surface,
  elements: readonly ModelElement[],
): Map<string, string[]> {
  const { scope, metadataKey, explicitKey, entries } = surface;
  const areas = elements
    .filter(({ fqn, kind }) => kind === "component" && within(fqn, scope))
    .map(({ fqn, metadata }) => ({
      fqn,
      exact: metadataList(metadata, explicitKey),
      modules: metadataList(metadata, "routeModules"),
      prefixes: metadataList(metadata, "routeIdPrefixes"),
      entries: [] as string[],
    }))
    .filter(({ exact, modules, prefixes }) => exact.length + modules.length + prefixes.length > 0);

  const routeModules = elements.filter(({ fqn }) => isRouteModule(fqn));
  for (const entry of entries) {
    const modules = new Set(
      (entry.operations ?? []).flatMap((operation) => {
        const matches = routeModules.filter(({ metadata }) =>
          metadataList(metadata, "operations").includes(operation),
        );
        // An MCP-specific tool can have an explicit rule without a contract operation.
        if (
          matches.length === 0 &&
          metadataKey === "tools" &&
          areas.some(({ exact }) => exact.includes(entry.name))
        ) {
          return [];
        }
        if (matches.length === 0) {
          throw new Error(
            `${scope} ${entry.name}: operation ${operation} has no contract route module`,
          );
        }
        return matches.map(({ fqn }) => fqn.slice(fqn.lastIndexOf(".") + 1));
      }),
    );
    const matches = matchingAreas(entry, areas, modules);
    if (matches.length !== 1 || matches[0] === undefined) {
      const reason =
        matches.length === 0
          ? "no area"
          : `multiple areas: ${matches.map(({ fqn }) => fqn).join(", ")}`;
      throw new Error(
        `${scope} ${metadataKey} entry ${JSON.stringify(entry.name)} matches ${reason}`,
      );
    }
    matches[0].entries.push(entry.name);
  }
  return new Map(areas.map(({ fqn, entries }) => [fqn, entries]));
}

async function cliRegistry(directory: string) {
  const registry = pathToFileURL(join(directory, "command-registry.ts")).href;
  const sdk = pathToFileURL(join(repoRoot, "packages/sdk/src/control-plane/index.ts")).href;
  // Like the CLI tests, load the SDK source so generation works before the SDK is built.
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      return nextResolve(
        specifier === "@splitch/sdk/control-plane" && context.parentURL?.split("?")[0] === registry
          ? sdk
          : specifier,
        context,
      );
    },
  });
  try {
    const { CLI_COMMANDS, META_COMMANDS } = (await tsImport(registry, import.meta.url)) as {
      CLI_COMMANDS: Parameters<typeof cliCommands>[1];
      META_COMMANDS: readonly string[];
    };
    return cliCommands(directory, CLI_COMMANDS, META_COMMANDS);
  } finally {
    hook.deregister();
  }
}

async function clientSurfaces(): Promise<Surface[]> {
  const mcpRegistry = pathToFileURL(join(workerApps["mcp-server"], "src/tool-registry.ts")).href;
  const [cli, mcp] = await Promise.all([
    cliRegistry(join(repoRoot, "apps/cli/src")),
    import(mcpRegistry) as Promise<{ MCP_TOOL_NAMES: ReadonlySet<string> }>,
  ]);
  return [
    {
      scope: "splitch.cli",
      metadataKey: "commands",
      explicitKey: "explicitCommands",
      entries: cli.map(({ path, operationIds }) => ({
        name: path.join(" "),
        operations: operationIds,
      })),
    },
    {
      scope: "splitch.mcp-server",
      metadataKey: "tools",
      explicitKey: "explicitTools",
      entries: [...mcp.MCP_TOOL_NAMES].map((name) => ({ name, operations: [name] })),
    },
    ...(["control-panel", "marketing"] as const).map((worker) => ({
      scope: `splitch.${worker}`,
      metadataKey: "routes",
      explicitKey: "explicitRouteIds",
      entries: routeTreeEntries(join(workerApps[worker], "src/routeTree.gen.ts")).map((name) => ({
        name,
      })),
    })),
  ];
}

export function clientAreasGenerator(elements: readonly ModelElement[]): Generator {
  return {
    output: "model/client-areas.gen.c4",
    async render() {
      return [
        generatedHeader("the client registries and model area rules"),
        "model {",
        ...(await clientSurfaces()).flatMap((surface) =>
          [...clientAreaMembership(surface, elements)]
            .filter(([, entries]) => entries.length > 0)
            .sort(([a], [b]) => a.localeCompare(b))
            .flatMap(([area, entries]) => [
              `  extend ${area} {`,
              `    metadata { ${surface.metadataKey} [${entries.sort().map(quoted).join(", ")}] }`,
              "  }",
            ]),
        ),
        "}",
        "",
      ].join("\n");
    },
  };
}
