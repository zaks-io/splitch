import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import ts from "typescript";
import { cell, counted, generatedHeader, identifier, markdown, quoted } from "../c4";
import { architectureDir, repoPath, workerApps } from "../workspace";
import type { Generator } from "./generator";

const sources: Record<string, { className: string; parents: readonly string[] }> = {
  "apps/analysis-api/src/run-attention-do.ts": {
    className: "AppRunAttentionDurableObject",
    parents: ["splitch.analysis-api.run-attention"],
  },
  "apps/control-plane-api/src/config-store-environment-snapshot.ts": {
    className: "ConfigStoreDurableObject",
    parents: ["splitch.control-plane-api.config-store-writer"],
  },
  "apps/auth-api/src/auth-abuse-rate-limit-do.ts": {
    className: "AuthAbuseRateLimitDurableObject",
    parents: ["splitch.auth-api.abuse-rate-limit"],
  },
  "apps/control-plane-api/src/panel-delegation-replay-do.ts": {
    className: "PanelDelegationReplayDurableObject",
    parents: ["splitch.control-plane-api.panel-delegation-replay"],
  },
  "apps/event-ingest-api/src/ingest-admission-gate.ts": {
    className: "IngestAdmissionGateDurableObject",
    parents: ["splitch.event-ingest-api.ingest-admission-gate"],
  },
  "packages/worker-runtime/src/mcp-delegation-replay.ts": {
    className: "McpDelegationReplayDurableObject",
    parents: [
      "splitch.analysis-api.mcp-delegation-replay",
      "splitch.control-plane-api.mcp-delegation-replay",
      "splitch.evaluation-api.mcp-delegation-replay",
    ],
  },
  "packages/cloudflare/src/state-schema.ts": {
    className: "SplitchState",
    parents: ["customer.cloudflare.splitch-state"],
  },
};

interface Column {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

interface Table {
  name: string;
  columns: Column[];
  indexes: string[];
}

interface DurableSchema {
  path: string;
  className: string;
  parents: readonly string[];
  tables: Table[];
}

const createTable = /\bCREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\b/i;

/** Use static SQL literals, including multiline schema constants. */
function schemaStatements(path: string, text: string): string[] {
  if (!createTable.test(text)) return [];
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest);
  const statements: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isStringLiteralLike(node) && createTable.test(node.text)) statements.push(node.text);
    if (ts.isTemplateExpression(node) && createTable.test(node.getText(file))) {
      throw new Error(`${path}: cannot read a templated SQLite table definition`);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return statements;
}

function schemaFiles(): string[] {
  const directories = [
    ...Object.values(workerApps).map((path) => join(path, "src")),
    join(architectureDir, "../worker-runtime/src"),
    join(architectureDir, "../cloudflare/src"),
  ];
  return directories
    .flatMap((directory) =>
      readdirSync(directory, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && /(?<!\.d|\.test|\.spec)\.ts$/.test(entry.name))
        .map((entry) => join(entry.parentPath, entry.name)),
    )
    .sort();
}

export function sqliteTables(statements: readonly string[]): Table[] {
  using db = new DatabaseSync(":memory:");
  for (const statement of statements) db.exec(statement);
  const names = db
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name",
    )
    .all();
  const columns = db.prepare(
    `SELECT name, type, "notnull" OR (pk = 1 AND type = 'INTEGER' AND NOT EXISTS (
      SELECT 1 FROM pragma_index_list(?1) WHERE origin = 'pk'
    )) AS "notnull", dflt_value, pk FROM pragma_table_xinfo(?1)`,
  );
  const indexes = db.prepare(
    "SELECT sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL ORDER BY name",
  );
  return names.map(({ name }) => {
    if (typeof name !== "string") throw new Error("SQLite table name must be a string");
    return {
      name,
      columns: columns.all({ "?1": name }) as unknown as Column[],
      indexes: indexes.all(name).map(({ sql }) => String(sql).replace(/\s+/g, " ")),
    };
  });
}

export function durableSchemas(): DurableSchema[] {
  const schemas = schemaFiles().flatMap((absolute) => {
    const path = repoPath(absolute);
    const statements = schemaStatements(path, readFileSync(absolute, "utf8"));
    if (statements.length === 0) return [];
    const tables = sqliteTables(statements);
    const owner = sources[path];
    if (!owner) {
      throw new Error(
        `${path}: model Durable Object tables ${tables.map(({ name }) => name).join(", ")}`,
      );
    }
    return [{ path, tables, ...owner }];
  });
  const missing = Object.keys(sources).find(
    (path) => !schemas.some((schema) => schema.path === path),
  );
  if (missing) throw new Error(`${missing}: modeled Durable Object schema is absent from code`);
  return schemas;
}

function renderTable({ name, columns, indexes }: Table, path: string) {
  const lines = [
    "| Column | Type | Nullable | Default | Key |",
    "| --- | --- | --- | --- | --- |",
    ...columns.map(({ name, type, notnull, dflt_value, pk }) => {
      const values = [
        name,
        type,
        notnull ? "no" : "yes",
        dflt_value ?? "",
        pk > 0 ? `PK (${pk})` : "",
      ];
      return `| ${values.map(cell).join(" | ")} |`;
    }),
    ...(indexes.length ? ["", ...indexes.map((index) => `- \`${index}\``)] : []),
  ];
  return [
    `    ${identifier(name)} = table ${quoted(name)} {`,
    "      #generated",
    `      summary ${quoted(counted(columns.length, "column"))}`,
    `      description ${markdown(lines, "      ")}`,
    `      link ${path} "SQLite schema definition"`,
    "    }",
  ];
}

export const durableObjectsGenerator: Generator = {
  output: "model/data/durable-object-sqlite.gen.c4",
  render() {
    return [
      generatedHeader("Durable Object SQLite schema definitions"),
      "model {",
      ...durableSchemas().flatMap(({ path, parents, tables }) => {
        const link = relative(
          join(architectureDir, "model/data"),
          join(architectureDir, "../..", path),
        );
        return parents.flatMap((parent) => [
          `  extend ${parent} {`,
          ...tables.flatMap((table) => renderTable(table, link)),
          "  }",
        ]);
      }),
      "}",
      "",
    ].join("\n");
  },
};
