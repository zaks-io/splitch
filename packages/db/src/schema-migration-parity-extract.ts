import { is, type SQL } from "drizzle-orm";
import {
  getTableConfig,
  SQLiteColumn,
  SQLiteSyncDialect,
  SQLiteTable,
} from "drizzle-orm/sqlite-core";
import {
  type ColumnSnapshot,
  columnListKey,
  type ForeignKeySnapshot,
  foreignKeyKey,
  type IndexSnapshot,
  type TableSchemaSnapshot,
} from "./schema-migration-parity-diff";

const EXCLUDED_SYSTEM_TABLES = new Set(["_cf_METADATA", "d1_migrations"]);
const SQLITE_DIALECT = new SQLiteSyncDialect();

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function normalizeSqlType(sqlType: string): string {
  return sqlType.trim().toLowerCase();
}

function normalizeFkAction(action: string | undefined): string {
  return (action ?? "NO ACTION").trim().toUpperCase();
}

function formatSqlParam(param: unknown): string {
  if (param === null) return "null";
  if (typeof param === "number") return String(param);
  if (typeof param === "boolean") return param ? "1" : "0";
  return `'${String(param).replaceAll("'", "''")}'`;
}

function inlineSqlParams(sqlText: string, params: unknown[]): string {
  if (params.length === 0) return sqlText;
  let paramIdx = 0;
  return sqlText.replace(/'(?:''|[^'])*'|\?/g, (token) => {
    if (token !== "?") return token;
    const param = params[paramIdx];
    paramIdx += 1;
    return formatSqlParam(param);
  });
}

function hasWrappingParens(expr: string): boolean {
  if (!expr.startsWith("(") || !expr.endsWith(")")) return false;
  let depth = 0;
  for (let i = 0; i < expr.length - 1; i += 1) {
    if (expr[i] === "(") depth += 1;
    else if (expr[i] === ")") depth -= 1;
    if (depth === 0) return false;
  }
  return true;
}

function stripOuterParens(expr: string): string {
  let result = expr.trim();
  while (hasWrappingParens(result)) {
    result = result.slice(1, -1).trim();
  }
  return result;
}

function normalizeSqlChunk(chunk: string, tableName: string): string {
  const tablePrefix = new RegExp(`(?:["\`]?${tableName}["\`]?\\.)`, "gi");
  return chunk
    .replace(tablePrefix, "")
    .replace(/["`]([^"`]+)["`]/g, "$1")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/\s*(<=|>=|!=|<>|=|<|>)\s*/g, " $1 ")
    .replace(/\s*([(),])\s*/g, "$1");
}

function normalizeWherePredicate(rawWhere: string, tableName: string): string {
  const parts: string[] = [];
  const tokenPattern = /'(?:''|[^'])*'|[^']+/g;
  for (const match of rawWhere.trim().replace(/;$/u, "").matchAll(tokenPattern)) {
    const token = match[0];
    parts.push(token.startsWith("'") ? token : normalizeSqlChunk(token, tableName));
  }
  // Never run whitespace normalization after joining: string literals like
  // 'rollout  active' must remain verbatim.
  return stripOuterParens(parts.join("").trim());
}

function extractDeclaredWhere(where: SQL | undefined, tableName: string): string | null {
  if (!where) return null;
  const query = SQLITE_DIALECT.sqlToQuery(where);
  return normalizeWherePredicate(inlineSqlParams(query.sql, query.params), tableName);
}

function extractAppliedWhere(
  createSql: string | null | undefined,
  tableName: string,
): string | null {
  if (!createSql) return null;
  const match = /\bWHERE\b([\s\S]+)$/i.exec(createSql);
  if (!match?.[1]) return null;
  return normalizeWherePredicate(match[1], tableName);
}

function snapshotDeclaredTable(table: SQLiteTable): TableSchemaSnapshot {
  const config = getTableConfig(table);

  const primaryKey =
    config.primaryKeys.length > 0
      ? (config.primaryKeys[0]?.columns.map((col) => col.name) ?? [])
      : config.columns.filter((col) => col.primary).map((col) => col.name);

  const columns: ColumnSnapshot[] = config.columns
    .map((col) => ({
      name: col.name,
      type: normalizeSqlType(col.getSQLType()),
      notNull: col.notNull,
      generated: col.generated ? (col.generated.mode ?? "virtual") : null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const foreignKeys: ForeignKeySnapshot[] = config.foreignKeys
    .map((fk) => {
      const ref = fk.reference();
      return {
        table: getTableConfig(ref.foreignTable).name,
        columns: ref.columns.map((col) => col.name),
        foreignColumns: ref.foreignColumns.map((col) => col.name),
        onDelete: normalizeFkAction(fk.onDelete),
      };
    })
    .sort((a, b) => foreignKeyKey(a).localeCompare(foreignKeyKey(b)));

  const indexes: IndexSnapshot[] = config.indexes
    .map((entry) => ({
      name: entry.config.name,
      columns: entry.config.columns.map((col) =>
        is(col, SQLiteColumn) ? col.name : "<expression>",
      ),
      unique: entry.config.unique,
      partial: Boolean(entry.config.where),
      where: extractDeclaredWhere(entry.config.where, config.name),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const inlineUniqueConstraints: string[][] = [
    ...config.columns.filter((col) => col.isUnique).map((col) => [col.name]),
    ...config.uniqueConstraints.map((entry) => entry.columns.map((col) => col.name)),
  ].sort((a, b) => columnListKey(a).localeCompare(columnListKey(b)));

  return { name: config.name, columns, primaryKey, foreignKeys, indexes, inlineUniqueConstraints };
}

export function extractDeclaredSchema(
  schemaNamespace: Record<string, unknown>,
): Record<string, TableSchemaSnapshot> {
  const snapshots: Record<string, TableSchemaSnapshot> = {};
  for (const value of Object.values(schemaNamespace)) {
    if (!is(value, SQLiteTable)) continue;
    const snapshot = snapshotDeclaredTable(value);
    snapshots[snapshot.name] = snapshot;
  }
  return snapshots;
}

async function readAppliedColumnsAndPk(
  d1: D1Database,
  quotedTable: string,
): Promise<{ columns: ColumnSnapshot[]; primaryKey: string[] }> {
  // table_xinfo exposes virtual/stored generated columns (hidden = 2 | 3) in
  // addition to ordinary columns (hidden = 0); hidden = 1 is SQLite-internal.
  const tableInfo = await d1
    .prepare(`PRAGMA table_xinfo(${quotedTable})`)
    .all<{ name: string; type: string; notnull: number; pk: number; hidden: number }>();

  const visibleRows = tableInfo.results.filter((row) => row.hidden !== 1);

  const primaryKey = [...visibleRows]
    .filter((row) => row.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((row) => row.name);

  const singleIntPk = primaryKey.length === 1 ? primaryKey[0] : undefined;

  const columns: ColumnSnapshot[] = visibleRows
    .map((row) => {
      const type = normalizeSqlType(row.type);
      // SQLite's single-column INTEGER PRIMARY KEY aliases rowid and cannot store
      // NULL even when DDL omits NOT NULL and PRAGMA table_xinfo returns 0.
      const isRowidAlias = row.name === singleIntPk && type === "integer";
      const generated: ColumnSnapshot["generated"] =
        row.hidden === 2 ? "virtual" : row.hidden === 3 ? "stored" : null;
      return { name: row.name, type, notNull: row.notnull === 1 || isRowidAlias, generated };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  return { columns, primaryKey };
}

async function readAppliedForeignKeys(
  d1: D1Database,
  tableName: string,
  quotedTable: string,
): Promise<ForeignKeySnapshot[]> {
  const fkRows = await d1.prepare(`PRAGMA foreign_key_list(${quotedTable})`).all<{
    id: number;
    seq: number;
    table: string;
    from: string;
    to: string | null;
    on_delete: string;
  }>();

  const fkGroups = new Map<number, typeof fkRows.results>();
  for (const row of fkRows.results) {
    const group = fkGroups.get(row.id) ?? [];
    group.push(row);
    fkGroups.set(row.id, group);
  }

  return [...fkGroups.values()]
    .map((group) => {
      const ordered = [...group].sort((a, b) => a.seq - b.seq);
      const first = ordered[0];
      if (!first) throw new Error(`${tableName}: empty foreign key group`);
      return {
        table: first.table,
        columns: ordered.map((row) => row.from),
        foreignColumns: ordered.map((row) => row.to ?? "<pk>"),
        onDelete: normalizeFkAction(first.on_delete),
      };
    })
    .sort((a, b) => foreignKeyKey(a).localeCompare(foreignKeyKey(b)));
}

async function readAppliedIndexes(
  d1: D1Database,
  tableName: string,
  quotedTable: string,
): Promise<{ indexes: IndexSnapshot[]; inlineUniqueConstraints: string[][] }> {
  const indexList = await d1.prepare(`PRAGMA index_list(${quotedTable})`).all<{
    name: string;
    unique: number;
    origin: string;
    partial: number;
  }>();

  const indexSqlRows = await d1
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ?")
    .bind(tableName)
    .all<{ name: string; sql: string | null }>();
  const indexSqlByName = new Map(indexSqlRows.results.map((row) => [row.name, row.sql]));

  const indexes: IndexSnapshot[] = [];
  const inlineUniqueConstraints: string[][] = [];

  for (const entry of indexList.results) {
    if (entry.origin === "pk") continue;
    const indexInfo = await d1
      .prepare(`PRAGMA index_info(${quoteIdentifier(entry.name)})`)
      .all<{ seqno: number; cid: number; name: string | null }>();
    const cols = [...indexInfo.results]
      .sort((a, b) => a.seqno - b.seqno)
      .map((row) => row.name ?? "<expression>");

    if (entry.origin === "c") {
      indexes.push({
        name: entry.name,
        columns: cols,
        unique: entry.unique === 1,
        partial: entry.partial === 1,
        where:
          entry.partial === 1
            ? extractAppliedWhere(indexSqlByName.get(entry.name), tableName)
            : null,
      });
    } else if (entry.origin === "u") {
      inlineUniqueConstraints.push(cols);
    }
  }

  indexes.sort((a, b) => a.name.localeCompare(b.name));
  inlineUniqueConstraints.sort((a, b) => columnListKey(a).localeCompare(columnListKey(b)));
  return { indexes, inlineUniqueConstraints };
}

export async function extractAppliedSchema(
  d1: D1Database,
): Promise<Record<string, TableSchemaSnapshot>> {
  const tableRows = await d1
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all<{ name: string }>();

  const snapshots: Record<string, TableSchemaSnapshot> = {};

  for (const { name: tableName } of tableRows.results) {
    if (EXCLUDED_SYSTEM_TABLES.has(tableName)) continue;
    const quotedTable = quoteIdentifier(tableName);
    const { columns, primaryKey } = await readAppliedColumnsAndPk(d1, quotedTable);
    const foreignKeys = await readAppliedForeignKeys(d1, tableName, quotedTable);
    const { indexes, inlineUniqueConstraints } = await readAppliedIndexes(
      d1,
      tableName,
      quotedTable,
    );
    snapshots[tableName] = {
      name: tableName,
      columns,
      primaryKey,
      foreignKeys,
      indexes,
      inlineUniqueConstraints,
    };
  }

  return snapshots;
}
