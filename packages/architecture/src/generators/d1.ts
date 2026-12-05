import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { is, SQL } from "drizzle-orm";
import { getTableConfig, SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import { cell, counted, generatedHeader, identifier, markdown, quoted } from "../c4";
import { architectureDir, repoPath } from "../workspace";
import type { Generator } from "./generator";

const require = createRequire(import.meta.url);
// The schema barrel drizzle-kit reads (packages/db/drizzle.config.ts); the package root exports
// only the tables its repositories need.
const schemaDir = join(dirname(require.resolve("@splitch/db")), "schema");
const schemaBarrel = join(schemaDir, "index.ts");
const OUTPUT = "model/data/d1.gen.c4";

type TableConfig = ReturnType<typeof getTableConfig>;
type Column = TableConfig["columns"][number];

/** Export name → schema module file, read from the barrel drizzle-kit itself reads. */
function moduleByExport(): Map<string, string> {
  const barrel = readFileSync(schemaBarrel, "utf8");
  const byExport = new Map<string, string>();
  for (const match of barrel.matchAll(/export\s*\{([^}]*)\}\s*from\s*"\.\/([^"]+)"/g)) {
    const [, names = "", module = ""] = match;
    for (const name of names.split(",").map((part) => part.trim())) {
      if (name !== "") byExport.set(name, module);
    }
  }
  return byExport;
}

export interface D1Table {
  module: string;
  config: TableConfig;
}

export async function schemaTables(): Promise<D1Table[]> {
  const modules = moduleByExport();
  const schema: Record<string, unknown> = await import(pathToFileURL(schemaBarrel).href);
  const tables = Object.entries(schema).flatMap(([name, value]) => {
    if (!is(value, SQLiteTable)) return [];
    const module = modules.get(name);
    if (module === undefined) {
      throw new Error(
        `D1 table export ${name} is not re-exported by packages/db/src/schema/index.ts`,
      );
    }
    return [{ module, config: getTableConfig(value) }];
  });
  return tables.sort(
    (a, b) => a.module.localeCompare(b.module) || a.config.name.localeCompare(b.config.name),
  );
}

export function moduleTitle(module: string): string {
  const words = module.split("-").join(" ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function columnKey(column: Column, config: TableConfig): string {
  const keys: string[] = [];
  const compositePk = config.primaryKeys.some((pk) => pk.columns.includes(column));
  if (column.primary || compositePk) keys.push("PK");
  const fk = config.foreignKeys.find((key) => key.reference().columns.includes(column));
  if (fk !== undefined) {
    const ref = fk.reference();
    const index = ref.columns.indexOf(column);
    const target = ref.foreignColumns[index];
    keys.push(`FK ${getTableConfig(ref.foreignTable).name}.${target?.name ?? "?"}`);
  }
  return [...keys, ...uniqueKeys(column, config)].join(", ");
}

interface UniqueGroup {
  name: string;
  parts: readonly unknown[];
  partial: boolean;
}

/** Columns a unique part constrains: the column itself, or every column its SQL expression reads. */
function constrainedColumns({ name, parts }: UniqueGroup): Column[] {
  return parts.flatMap((part) => {
    if (is(part, SQLiteColumn)) return [part];
    const columns = is(part, SQL)
      ? part.queryChunks.filter((chunk) => is(chunk, SQLiteColumn))
      : [];
    if (columns.length === 0) {
      throw new Error(`unique index ${name} has an expression the D1 generator cannot attribute`);
    }
    return columns;
  });
}

/** Column-level `unique()`, table-level `unique(...)`, and `uniqueIndex(...)` all constrain the column. */
export function uniqueKeys(column: Column, config: TableConfig): string[] {
  const groups: UniqueGroup[] = [
    ...(column.isUnique ? [{ name: column.name, parts: [column], partial: false }] : []),
    ...config.uniqueConstraints.map(({ name, columns }) => ({
      name: name ?? config.name,
      parts: columns,
      partial: false,
    })),
    ...config.indexes
      .filter(({ config: index }) => index.unique)
      .map(({ config: index }) => ({
        name: index.name,
        parts: index.columns,
        partial: index.where !== undefined,
      })),
  ];
  return [
    ...new Set(
      groups.filter((group) => constrainedColumns(group).includes(column)).map(uniqueLabel),
    ),
  ];
}

function uniqueLabel({ parts, partial }: UniqueGroup): string {
  const names = parts.map((part) => (is(part, SQLiteColumn) ? part.name : "expression"));
  const scope =
    names.length === 1 && is(parts[0], SQLiteColumn) ? "unique" : `unique (${names.join(", ")})`;
  return partial ? `${scope}, partial` : scope;
}

function columnType(column: Column): string {
  const values = column.enumValues;
  if (values !== undefined && values.length > 0)
    return `${column.getSQLType()} (${values.join(", ")})`;
  return column.getSQLType();
}

function columnsTable(config: TableConfig): string[] {
  const rows = config.columns.map((column) =>
    [
      column.name,
      columnType(column),
      column.notNull ? "no" : "yes",
      column.hasDefault ? "yes" : "",
      columnKey(column, config),
    ]
      .map(cell)
      .join(" | "),
  );
  return [
    "| Column | Type | Nullable | Default | Key |",
    "| --- | --- | --- | --- | --- |",
    ...rows.map((row) => `| ${row} |`),
  ];
}

function tableElement(module: string, config: TableConfig): string {
  const source = join(schemaDir, `${module}.ts`);
  const link = relative(join(architectureDir, "model/data"), source).split("\\").join("/");
  const indent = "      ";
  return [
    `${indent}${identifier(config.name)} = table ${quoted(config.name)} {`,
    `${indent}  #generated`,
    `${indent}  technology "D1 table"`,
    `${indent}  summary ${quoted(counted(config.columns.length, "column"))}`,
    `${indent}  description ${markdown(columnsTable(config), `${indent}  `)}`,
    `${indent}  metadata {`,
    `${indent}    table ${quoted(config.name)}`,
    `${indent}    source ${quoted(repoPath(source))}`,
    `${indent}  }`,
    `${indent}  link ${link} "Drizzle schema"`,
    `${indent}}`,
  ].join("\n");
}

function foreignKeyRelationships(tables: readonly D1Table[]): string[] {
  const fqnByTable = new Map(
    tables.map(({ module, config }) => [config.name, `splitch.d1.${module}.${config.name}`]),
  );
  const fqn = (table: string) => {
    const found = fqnByTable.get(table);
    if (found === undefined) throw new Error(`foreign key targets unknown D1 table ${table}`);
    return found;
  };
  return tables.flatMap(({ config }) =>
    config.foreignKeys
      .map((key) => key.reference())
      .filter((ref) => getTableConfig(ref.foreignTable).name !== config.name)
      .map((ref) => {
        const target = getTableConfig(ref.foreignTable).name;
        const columns = ref.columns.map((column) => column.name).join(", ");
        return `  ${fqn(config.name)} -[references]-> ${fqn(target)} ${quoted(columns)}`;
      }),
  );
}

async function render(): Promise<string> {
  const tables = await schemaTables();
  const modules = [...new Set(tables.map((table) => table.module))];
  const domains = modules.map((module) => {
    const inModule = tables.filter((table) => table.module === module);
    const elements = inModule.map((table) => tableElement(module, table.config));
    return [
      `    ${identifier(module)} = dataDomain ${quoted(moduleTitle(module))} {`,
      "      #generated",
      `      description ${quoted(inModule.map((table) => table.config.name).join(", "))}`,
      ...elements.flatMap((element) => ["", element]),
      "    }",
    ].join("\n");
  });
  const relationships = [...new Set(foreignKeyRelationships(tables))];
  return [
    generatedHeader("the Drizzle schema in packages/db/src/schema"),
    "model {",
    "  extend splitch.d1 {",
    domains.join("\n\n"),
    "  }",
    "",
    ...relationships,
    "}",
    "",
  ].join("\n");
}

export const d1Generator: Generator = { output: OUTPUT, render };
