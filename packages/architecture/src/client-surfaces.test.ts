import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { type CliCommand, cliCommands } from "./cli-operations";
import {
  type ClientRegistry,
  clientSurfaceProblems,
  cliRouteProblems,
  routeTreeEntries,
} from "./client-surfaces";
import { isRouteModule, loadModel, type ModelSnapshot } from "./model";
import { architectureDir, workerApps } from "./workspace";

// Like the CLI's own tests, use the SDK's source entry so this check needs no build artifacts.
vi.mock("@splitch/sdk/control-plane", () => import("../../sdk/src/control-plane/index"));

interface CliRegistryModule {
  CLI_COMMANDS: Parameters<typeof cliCommands>[1];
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
  let commands: CliCommand[];
  beforeAll(() => {
    commands = cliCommands(
      join(architectureDir, "../../apps/cli/src"),
      cli.CLI_COMMANDS,
      cli.META_COMMANDS,
    );
  });

  it("draws a relationship for exactly the route modules each area's commands call", () => {
    expect(cliRouteProblems(commands, model.elements, model.relationships)).toEqual([]);
  });

  it("reads the operations splitch use resolves its selectors with", () => {
    expect(commands.find(({ path }) => path.join(" ") === "use")?.operationIds).toEqual([
      "apps_get",
      "environments_get",
    ]);
  });

  it.each([
    ["flags list", ["principal_flags_list", "flags_list"]],
    ["flags verify", ["sdk_verify", "client_key_get"]],
    ["flag-targeting-rules add", ["flag_targeting_rules_replace", "flags_get", "flag_config_get"]],
    [
      "tokens create",
      ["personal_access_tokens_create", "apps_get", "personal_access_tokens_revoke"],
    ],
    [
      "tokens rotate",
      [
        "personal_access_tokens_rotate",
        "apps_get",
        "personal_access_tokens_list",
        "personal_access_tokens_revoke",
      ],
    ],
    ["context", ["principal_capabilities_get"]],
  ] as const)("traces every operation for splitch %s", (path, operations) => {
    expect(
      new Set(commands.find((command) => command.path.join(" ") === path)?.operationIds),
    ).toEqual(new Set(operations));
  });

  it("requires CLI relationships to route modules to be calls", () => {
    const relationships = model.relationships.map((relationship) =>
      relationship.source === "splitch.cli.results" && isRouteModule(relationship.target)
        ? { ...relationship, kind: null }
        : relationship,
    );
    expect(cliRouteProblems(commands, model.elements, relationships)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /^splitch\.cli\.results -> .*: a CLI relationship to a route module must be -\[calls\]->$/,
        ),
      ]),
    );
  });

  it("names a relationship no command backs and a call the model does not draw", () => {
    const privacy = "splitch.control-plane-api.public-door.routes-privacy";
    const audit = "splitch.control-plane-api.public-door.routes-app-audit";
    const relationships = [
      ...model.relationships.filter(
        ({ source, target }) => !(source === "splitch.cli.results" && target === audit),
      ),
      { source: "splitch.cli.results", target: privacy, kind: "calls" },
    ];
    expect(cliRouteProblems(commands, model.elements, relationships)).toEqual([
      `splitch.cli.results -> ${audit}: a CLI command calls this route module but the model draws no relationship`,
      `splitch.cli.results -> ${privacy}: no CLI command in this area calls this route module`,
    ]);
  });
});

describe("CLI operation tracing", () => {
  const directory = join(architectureDir, ".turbo/cli-operations-fixture");
  const route = (name: string) => `splitch.control-plane-api.public-door.routes-${name}`;
  const primaryCalls = [
    { source: "splitch.cli.flags", target: route("flags"), kind: "calls" },
    { source: "splitch.cli.organization-apps", target: route("account"), kind: "calls" },
  ];
  const missingCredentialCall = `splitch.cli.flags -> ${route("credentials")}: a CLI command calls this route module but the model draws no relationship`;

  function trace(body: string, helper?: string) {
    const source = [
      helper ? 'import { read as lookup } from "./helper.js";' : "",
      "declare const sdk: { callOperationById(id: string): void };",
      "function executeCommand(command: { kind: string; operationId: string }, invocation: { operation: string }) {",
      '  if (command.kind === "specialized") run(invocation);',
      "  sdk.callOperationById(command.operationId);",
      "}",
      "function run(invocation: { operation: string }) {",
      body,
      "}",
    ].join("\n");
    const sources = new Map([[join(directory, "execute.ts"), source]]);
    if (helper) sources.set(join(directory, "helper.ts"), helper);
    return cliCommands(
      directory,
      [
        { path: ["flags", "create"], kind: "specialized", operationId: "flags_create" },
        { path: ["orgs", "get"], kind: "api", operationId: "organizations_get" },
      ],
      [],
      sources,
    );
  }

  it("attributes a secondary operation to the area that dispatches its executor", () => {
    const commands = trace(`
      const help = "principal_capabilities_get";
      sdk.callOperationById("client_key_get");
    `);
    expect(cliRouteProblems(commands, model.elements, primaryCalls)).toEqual([
      missingCredentialCall,
    ]);
  });

  it("follows a literal-valued parameter into an imported helper", () => {
    const commands = trace(
      '  lookup("client_key_get");',
      `
      declare const sdk: { callOperationById(id: string): void };
      export function read(operation: string) {
        return sdk.callOperationById(operation);
      }
    `,
    );
    expect(cliRouteProblems(commands, model.elements, primaryCalls)).toEqual([
      missingCredentialCall,
    ]);
  });

  it("reports the source position of an unresolved operation", () => {
    expect(() => trace("  sdk.callOperationById(invocation.operation);")).toThrow(
      "execute.ts:8: splitch flags create: cannot resolve the operation ID passed to callOperationById",
    );
  });

  it.each([
    [
      "a callback stored on an object an external function runs",
      'retry({ run: () => sdk.callOperationById("client_key_get") });',
    ],
    [
      "a constructor",
      'class Reader { constructor() { sdk.callOperationById("client_key_get"); } } new Reader();',
    ],
  ])("fails on a call no dispatch reaches: %s", (_, body) => {
    expect(() => trace(`  declare function retry(options: object): void;\n  ${body}`)).toThrow(
      "no CLI command's traced dispatch reaches this callOperationById",
    );
  });

  it.each([
    [
      "a reassigned property",
      'const input = { op: "flags_get" }; input.op = "client_key_get"; sdk.callOperationById(input.op);',
    ],
    [
      "a reassigned parameter",
      'function pick(op: string) { op = "client_key_get"; sdk.callOperationById(op); } pick("flags_get");',
    ],
  ])("fails instead of reading a stale operation ID: %s", (_, body) => {
    expect(() => trace(`  ${body}`)).toThrow("cannot resolve the operation ID");
  });

  it("fails on recursion that passes a new operation ID", () => {
    const body = `
      function read(op: string, again: boolean) {
        sdk.callOperationById(op);
        if (again) read("client_key_get", false);
      }
      read("flags_get", true);`;
    expect(() => trace(body)).toThrow("a recursive function that calls an operation");
  });

  it("ends a braced case at its break", () => {
    const source = [
      "declare const sdk: { callOperationById(id: string): void };",
      "function executeCommand(command: { kind: string; operationId: string }) {",
      "  switch (command.kind) {",
      '    case "specialized": { sdk.callOperationById("flags_get"); break; }',
      '    case "api": sdk.callOperationById("client_key_get");',
      "  }",
      "}",
    ].join("\n");
    const commands = cliCommands(
      directory,
      [
        { path: ["flags", "create"], kind: "specialized", operationId: "flags_create" },
        { path: ["flags", "verify"], kind: "api", operationId: "sdk_verify" },
      ],
      [],
      new Map([[join(directory, "execute.ts"), source]]),
    );
    expect(commands.map(({ operationIds }) => operationIds)).toEqual([
      ["flags_create", "flags_get"],
      ["sdk_verify", "client_key_get"],
    ]);
  });
});
