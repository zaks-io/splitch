export interface ColumnSnapshot {
  name: string;
  type: string;
  notNull: boolean;
  generated: "virtual" | "stored" | null;
}

export interface ForeignKeySnapshot {
  table: string;
  columns: string[];
  foreignColumns: string[];
  onDelete: string;
}

export interface IndexSnapshot {
  name: string;
  columns: string[];
  unique: boolean;
  partial: boolean;
  where: string | null;
}

export interface TableSchemaSnapshot {
  name: string;
  columns: ColumnSnapshot[];
  primaryKey: string[];
  foreignKeys: ForeignKeySnapshot[];
  indexes: IndexSnapshot[];
  inlineUniqueConstraints: string[][];
}

interface NamedItemDrift<T> {
  declaredOnly?: T[];
  appliedOnly?: T[];
  mismatched?: Array<{ name: string; declared: T; applied: T }>;
}

interface SetItemDrift<T> {
  declaredOnly?: T[];
  appliedOnly?: T[];
}

interface TableParityDrift {
  columns?: NamedItemDrift<ColumnSnapshot>;
  primaryKey?: { declared: string[]; applied: string[] };
  foreignKeys?: SetItemDrift<ForeignKeySnapshot>;
  indexes?: NamedItemDrift<IndexSnapshot>;
  inlineUniqueConstraints?: SetItemDrift<string[]>;
}

interface SchemaParityDrift {
  declaredOnlyTables: string[];
  appliedOnlyTables: string[];
  tables: Record<string, TableParityDrift>;
}

export function foreignKeyKey(fk: ForeignKeySnapshot): string {
  return `${fk.table}(${fk.columns.join(",")}->${fk.foreignColumns.join(",")})@${fk.onDelete}`;
}

export function columnListKey(columns: string[]): string {
  return columns.join(",");
}

function diffNamedItems<T extends { name: string }>(
  declared: T[],
  applied: T[],
  equals: (a: T, b: T) => boolean,
): NamedItemDrift<T> | undefined {
  const declaredByName = new Map(declared.map((item) => [item.name, item]));
  const appliedByName = new Map(applied.map((item) => [item.name, item]));

  const declaredOnly = declared.filter((item) => !appliedByName.has(item.name));
  const appliedOnly = applied.filter((item) => !declaredByName.has(item.name));
  const mismatched = declared.flatMap((item) => {
    const other = appliedByName.get(item.name);
    return other && !equals(item, other)
      ? [{ name: item.name, declared: item, applied: other }]
      : [];
  });

  if (declaredOnly.length === 0 && appliedOnly.length === 0 && mismatched.length === 0) {
    return undefined;
  }

  return {
    ...(declaredOnly.length > 0 ? { declaredOnly } : {}),
    ...(appliedOnly.length > 0 ? { appliedOnly } : {}),
    ...(mismatched.length > 0 ? { mismatched } : {}),
  };
}

function diffKeyedItems<T>(
  declared: T[],
  applied: T[],
  toKey: (item: T) => string,
): SetItemDrift<T> | undefined {
  const declaredKeys = new Set(declared.map(toKey));
  const appliedKeys = new Set(applied.map(toKey));
  const declaredOnly = declared.filter((item) => !appliedKeys.has(toKey(item)));
  const appliedOnly = applied.filter((item) => !declaredKeys.has(toKey(item)));

  if (declaredOnly.length === 0 && appliedOnly.length === 0) return undefined;
  return {
    ...(declaredOnly.length > 0 ? { declaredOnly } : {}),
    ...(appliedOnly.length > 0 ? { appliedOnly } : {}),
  };
}

function columnsEqual(a: ColumnSnapshot, b: ColumnSnapshot): boolean {
  return a.type === b.type && a.notNull === b.notNull && a.generated === b.generated;
}

function indexesEqual(a: IndexSnapshot, b: IndexSnapshot): boolean {
  return (
    a.unique === b.unique &&
    a.partial === b.partial &&
    a.where === b.where &&
    columnListKey(a.columns) === columnListKey(b.columns)
  );
}

function diffTable(
  dec: TableSchemaSnapshot,
  app: TableSchemaSnapshot,
): TableParityDrift | undefined {
  const drift: TableParityDrift = {};

  const columns = diffNamedItems(dec.columns, app.columns, columnsEqual);
  if (columns) drift.columns = columns;

  if (columnListKey(dec.primaryKey) !== columnListKey(app.primaryKey)) {
    drift.primaryKey = { declared: dec.primaryKey, applied: app.primaryKey };
  }

  const foreignKeys = diffKeyedItems(dec.foreignKeys, app.foreignKeys, foreignKeyKey);
  if (foreignKeys) drift.foreignKeys = foreignKeys;

  const indexes = diffNamedItems(dec.indexes, app.indexes, indexesEqual);
  if (indexes) drift.indexes = indexes;

  const inlineUniqueConstraints = diffKeyedItems(
    dec.inlineUniqueConstraints,
    app.inlineUniqueConstraints,
    columnListKey,
  );
  if (inlineUniqueConstraints) drift.inlineUniqueConstraints = inlineUniqueConstraints;

  return Object.keys(drift).length > 0 ? drift : undefined;
}

export function compareSchemas(
  declared: Record<string, TableSchemaSnapshot>,
  applied: Record<string, TableSchemaSnapshot>,
): SchemaParityDrift {
  const declaredNames = Object.keys(declared).sort();
  const appliedNames = Object.keys(applied).sort();

  const declaredOnlyTables = declaredNames.filter((name) => !(name in applied));
  const appliedOnlyTables = appliedNames.filter((name) => !(name in declared));
  const tables: Record<string, TableParityDrift> = {};

  for (const tableName of declaredNames) {
    const dec = declared[tableName];
    const app = applied[tableName];
    if (!dec || !app) continue;
    const tableDrift = diffTable(dec, app);
    if (tableDrift) tables[tableName] = tableDrift;
  }

  return { declaredOnlyTables, appliedOnlyTables, tables };
}
