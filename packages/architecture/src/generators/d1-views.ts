import { generatedHeader, identifier, quoted } from "../c4";
import { moduleTitle, schemaTables } from "./d1";
import type { Generator } from "./generator";

/** One view per schema module, plus the overview that drills down into them. */
async function render(): Promise<string> {
  const tables = await schemaTables();
  const modules = [...new Set(tables.map((table) => table.module))];
  const moduleViews = modules.map((module) => {
    const count = tables.filter((table) => table.module === module).length;
    return [
      `  view d1-${identifier(module)} of splitch.d1.${identifier(module)} {`,
      `    title ${quoted(moduleTitle(module))}`,
      `    description ${quoted(
        `${count === 1 ? "The table" : `The ${count} tables`} in packages/db/src/schema/${module}.ts, ` +
          "with the tables their foreign keys reference and the components that write them.",
      )}`,
      "    include *",
      "    autoLayout LeftRight",
      "  }",
    ].join("\n");
  });
  return [
    generatedHeader("the Drizzle schema in packages/db/src/schema"),
    'views "4 Data / D1" {',
    "",
    "  view d1 of splitch.d1 {",
    '    title "D1 overview"',
    `    description ${quoted(
      `D1 is the source of truth for the control plane: ${tables.length} tables in ${modules.length} ` +
        "schema modules. Arrows between modules are foreign keys; open a module for its columns.",
    )}`,
    "    include *",
    "  }",
    ...moduleViews.flatMap((view) => ["", view]),
    "}",
    "",
  ].join("\n");
}

export const d1ViewsGenerator: Generator = { output: "model/views/data/d1.gen.c4", render };
