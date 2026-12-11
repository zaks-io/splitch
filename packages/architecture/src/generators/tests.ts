import { generatedHeader, quoted } from "../c4";
import type { ModelElement, ModelLink } from "../model";
import { buildTestMap, type NodeTestInventory } from "../tests-map";
import type { Generator } from "./generator";

function renderListField(name: string, items: readonly string[]): string[] {
  if (items.length === 0) return [];
  if (items.length === 1 && items[0]) {
    return [`      ${name} [${quoted(items[0])}]`];
  }
  return [
    `      ${name} [`,
    ...items.map((item, index) => `        ${quoted(item)}${index < items.length - 1 ? "," : ""}`),
    "      ]",
  ];
}

function renderNodeTests({
  fqn,
  unitTests,
  integrationTests,
  pipeTests,
}: NodeTestInventory): string[] {
  const fields = [
    ...renderListField("unitTests", unitTests),
    ...renderListField("integrationTests", integrationTests),
    ...renderListField("pipeTests", pipeTests),
  ];
  if (fields.length === 0) return [];
  return [`  extend ${fqn} {`, "    metadata {", ...fields, "    }", "  }"];
}

export function testsGenerator(
  elements: readonly ModelElement[],
  links: readonly ModelLink[],
): Generator {
  return {
    output: "model/tests.gen.c4",
    render() {
      const { byNode } = buildTestMap({ elements, links });
      const blocks = [...byNode.values()]
        .sort((left, right) => left.fqn.localeCompare(right.fqn))
        .flatMap(renderNodeTests);
      return [
        generatedHeader("the repository test suites and model source links"),
        "model {",
        ...blocks,
        "}",
        "",
      ].join("\n");
    },
  };
}
