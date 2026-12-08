import { expect, it } from "vitest";
import { packageEdges } from "./packages";

it("omits a dev-only dependency without a modeled library", () => {
  const apps = new Map([
    [
      "splitch.cli",
      {
        name: "@splitch/cli",
        dependencies: { "@splitch/sdk": "workspace:^" },
        devDependencies: { "@splitch/test-fixtures": "workspace:*" },
      },
    ],
  ]);
  const elements = [
    { fqn: "splitch.cli", kind: "cli", metadata: {} },
    { fqn: "splitch.shared-packages.sdk", kind: "library", metadata: {} },
  ];
  expect(packageEdges(apps, elements)).toEqual([
    "splitch.cli -[uses]-> splitch.shared-packages.sdk",
  ]);
});
