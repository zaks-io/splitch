import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { cell, counted, generatedHeader, identifier, markdown, quoted } from "../c4";
import type { Generator } from "./generator";

const require = createRequire(import.meta.url);
// Resolved through the workspace devDependency, so `turbo --affected` reruns this package when it changes.
const schemaPath = join(
  dirname(require.resolve("@splitch/convex/package.json")),
  "src/component/schema.ts",
);
const source = "packages/convex/src/component/schema.ts";
export const convexParent = "customer.convex.convex-component";

type Fields = Readonly<Record<string, { fieldType: Validator; optional: boolean }>>;
type Validator =
  | { type: "string" | "number" | "bigint" | "boolean" | "null" | "bytes" | "any" | "commitTs" }
  | { type: "id"; tableName: string }
  | { type: "literal"; value: unknown }
  | { type: "union"; value: Validator[] }
  | { type: "object"; value: Fields }
  | { type: "array"; value: Validator }
  | { type: "record"; keys: Validator; values: { fieldType: Validator } };

interface Index {
  indexDescriptor: string;
  fields: string[];
}

interface ConvexTable {
  tableName: string;
  documentType: Validator;
  indexes: Index[];
}

function typeName(validator: Validator): string {
  switch (validator.type) {
    case "id":
      return `id(${validator.tableName})`;
    case "literal":
      return JSON.stringify(validator.value);
    case "union":
      return validator.value.map(typeName).join(" | ");
    case "object":
      return `{ ${Object.entries(validator.value).map(fieldSignature).join(", ")} }`;
    case "array":
      return `Array<${typeName(validator.value)}>`;
    case "record":
      return `Record<${typeName(validator.keys)}, ${typeName(validator.values.fieldType)}>`;
    default:
      return validator.type;
  }
}

function fieldSignature([name, { fieldType, optional }]: [string, Fields[string]]): string {
  return `${name}${optional ? "?" : ""}: ${typeName(fieldType)}`;
}

export async function convexTables(): Promise<ConvexTable[]> {
  const { default: schema }: { default: { export(): string } } = await import(
    pathToFileURL(schemaPath).href
  );
  // Use the schema payload consumed by the installed Convex framework.
  const { tables }: { tables: ConvexTable[] } = JSON.parse(schema.export());
  return tables.sort((a, b) => a.tableName.localeCompare(b.tableName));
}

function renderTable({ tableName, documentType, indexes }: ConvexTable) {
  if (documentType.type !== "object") {
    throw new Error(`Convex table ${tableName}: expected an object, got ${documentType.type}`);
  }
  const lines = [
    "| Field | Type | Optional |",
    "| --- | --- | --- |",
    ...Object.entries(documentType.value).map(
      ([name, { fieldType, optional }]) =>
        `| ${cell(name)} | ${cell(typeName(fieldType))} | ${optional ? "yes" : ""} |`,
    ),
    "",
    ...indexes.map(({ indexDescriptor, fields }) => `- ${indexDescriptor} (${fields.join(", ")})`),
  ];
  return [
    `    ${identifier(tableName)} = table ${quoted(tableName)} {`,
    "      #generated",
    `      summary ${quoted(counted(Object.keys(documentType.value).length, "field"))}`,
    `      description ${markdown(lines, "      ")}`,
    '      link ../../../convex/src/component/schema.ts "Component schema"',
    "    }",
  ];
}

export const convexGenerator: Generator = {
  output: "model/data/convex.gen.c4",
  async render() {
    return [
      generatedHeader(source),
      "model {",
      `  extend ${convexParent} {`,
      ...(await convexTables()).flatMap(renderTable),
      "  }",
      "}",
      "",
    ].join("\n");
  },
};
