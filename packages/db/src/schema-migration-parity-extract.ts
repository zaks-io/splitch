import { is } from "drizzle-orm";
import { getTableConfig, SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import {
  type ColumnSnapshot,
  columnListKey,
  type ForeignKeySnapshot,
  foreignKeyKey,
  type IndexSnapshot,
  type TableSchemaSnapshot,
} from "./schema-migration-parity-diff";

const EXCLUDED_SYSTEM_TABLES = new Set(["_cf_METADATA", "d1_migrations"]);

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function normalizeSqlType(sqlType: string): string {
  return sqlType.trim().toLowerCase();
}

function normalizeFkAction(action: string | undefined): string {
  return (action ?? "NO ACTION").trim().toUpperCase();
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
  const tableInfo = await d1
    .prepare(`PRAGMA table_info(${quotedTable})`)
    .all<{ name: string; type: string; notnull: number; pk: number }>();

  const primaryKey = [...tableInfo.results]
    .filter((row) => row.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((row) => row.name);

  const singleIntPk = primaryKey.length === 1 ? primaryKey[0] : undefined;

  const columns: ColumnSnapshot[] = tableInfo.results
    .map((row) => {
      const type = normalizeSqlType(row.type);
      // SQLite's single-column INTEGER PRIMARY KEY aliases rowid and cannot store
      // NULL even when DDL omits NOT NULL and PRAGMA table_info returns 0.
      const isRowidAlias = row.name === singleIntPk && type === "integer";
      return { name: row.name, type, notNull: row.notnull === 1 || isRowidAlias };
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
  quotedTable: string,
): Promise<{ indexes: IndexSnapshot[]; inlineUniqueConstraints: string[][] }> {
  const indexList = await d1.prepare(`PRAGMA index_list(${quotedTable})`).all<{
    name: string;
    unique: number;
    origin: string;
    partial: number;
  }>();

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
    const { indexes, inlineUniqueConstraints } = await readAppliedIndexes(d1, quotedTable);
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
