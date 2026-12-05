import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  type CliCommand,
  type ClientRegistry,
  clientSurfaceProblems,
  cliRouteProblems,
  routeTreeEntries,
  useCommand,
} from "./client-surfaces";
import { loadModel, type ModelSnapshot } from "./model";
import { architectureDir, workerApps } from "./workspace";

// Like the CLI's own tests, use the SDK's source entry so this check needs no build artifacts.
vi.mock("@splitch/sdk/control-plane", () => import("../../sdk/src/control-plane/index"));

interface CliRegistryModule {
  CLI_COMMANDS: readonly CliCommand[];
  META_COMMANDS: readonly string[];
}

let model: ModelSnapshot;
let cli: CliRegistryModule;
let mcpTools: ReadonlySet<string>;

beforeAll(async () => {
  model = await loadModel();
  cli = await vi.importActual<CliRegistryModule>(
    join(architectureDir, "../../apps/cli/src/command-registry.ts"),
  );
  const mcp = await vi.importActual<{ MCP_TOOL_NAMES: ReadonlySet<string> }>(
    join(workerApps["mcp-server"], "src/tool-registry.ts"),
  );
  mcpTools = mcp.MCP_TOOL_NAMES;
});

const registries: readonly [name: string, load: () => ClientRegistry][] = [
  [
    "Control Panel routes",
    () => ({
      scope: "splitch.control-panel",
      metadataKey: "routes",
      entries: routeTreeEntries(join(workerApps["control-panel"], "src/routeTree.gen.ts")),
    }),
  ],
  [
    "Marketing routes",
    () => ({
      scope: "splitch.marketing",
      metadataKey: "routes",
      entries: routeTreeEntries(join(workerApps.marketing, "src/routeTree.gen.ts")),
    }),
  ],
  [
    "CLI commands",
    () => ({
      scope: "splitch.cli",
      metadataKey: "commands",
      entries: [...cli.CLI_COMMANDS.map(({ path }) => path.join(" ")), ...cli.META_COMMANDS],
    }),
  ],
  ["MCP tools", () => ({ scope: "splitch.mcp-server", metadataKey: "tools", entries: mcpTools })],
];

describe.each(registries)("%s", (_name, load) => {
  it("maps every registry entry to exactly one modeled area", () => {
    expect(clientSurfaceProblems(load(), model.elements)).toEqual([]);
  });

  it("names an entry with no modeled area", () => {
    const registry = load();
    expect(
      clientSurfaceProblems(
        { ...registry, entries: [...registry.entries, "new-entry"] },
        model.elements,
      ),
    ).toEqual([`${registry.scope} (${registry.metadataKey}): new-entry has no modeled area`]);
  });
});

describe("CLI route modules", () => {
  const commands = () => [
    ...cli.CLI_COMMANDS,
    useCommand(join(architectureDir, "../../apps/cli/src/execute-use.ts")),
  ];

  it("draws a relationship for exactly the route modules each area's commands call", () => {
    expect(cliRouteProblems(commands(), model.elements, model.relationships)).toEqual([]);
  });

  it("reads the operations splitch use resolves its selectors with", () => {
    expect(useCommand(join(architectureDir, "../../apps/cli/src/execute-use.ts"))).toEqual({
      path: ["use"],
      operationId: "apps_get",
      alternateOperationIds: ["environments_get"],
    });
  });

  it("names a relationship no command backs and a call the model does not draw", () => {
    const privacy = "splitch.control-plane-api.public-door.routes-privacy";
    const audit = "splitch.control-plane-api.public-door.routes-app-audit";
    const relationships = [
      ...model.relationships.filter(
        ({ source, target }) => !(source === "splitch.cli.results" && target === audit),
      ),
      { source: "splitch.cli.results", target: privacy },
    ];
    expect(cliRouteProblems(commands(), model.elements, relationships)).toEqual([
      `splitch.cli.results -> ${audit}: a CLI command calls this route module but the model draws no relationship`,
      `splitch.cli.results -> ${privacy}: no CLI command in this area calls this route module`,
    ]);
  });
});
