import { expect, it } from "vitest";
import { clientAreaMembership } from "./client-areas";

it("reports a CLI command that matches two modeled areas", () => {
  const registry = {
    scope: "splitch.cli",
    metadataKey: "commands",
    explicitKey: "explicitCommands",
    entries: [{ name: "flags list", operations: ["flags_list"] }],
  };
  const model = [
    {
      fqn: "splitch.control-plane-api.public-door.routes-flags",
      kind: "component",
      metadata: { operations: ["flags_list"] },
    },
    ...["flags", "inventory"].map((area) => ({
      fqn: `splitch.cli.${area}`,
      kind: "component",
      metadata: { routeModules: ["routes-flags"] },
    })),
  ];
  expect(() => clientAreaMembership(registry, model)).toThrow(
    'splitch.cli commands entry "flags list" matches multiple areas: splitch.cli.flags, splitch.cli.inventory',
  );
});
