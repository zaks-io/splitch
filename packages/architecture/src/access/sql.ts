import { DatabaseSync } from "node:sqlite";

export interface TableAccess {
  kind: "reads" | "writes";
  table: string;
}

const sqlToken =
  /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`[^`]*`|\[[^\]]*\]|[\w$]+|\?|[^\s]/g;
const identifier = /^(?:[a-z_]\w*|["`[][\w$]+["`\]])$/i;
const conflict = new Set(["abort", "fail", "ignore", "replace", "rollback"]);
const tableFunctions = new Set(["json_each", "json_tree", "jsonb_each", "jsonb_tree"]);

function tokens(sql: string): string[] {
  return (sql.match(sqlToken) ?? [])
    .filter((token) => !/^(?:--|\/\*)/.test(token))
    .map((token) => token.toLowerCase());
}

function bare(token: string): string {
  return token.replace(/^["`[]|["`\]]$/g, "");
}

function closeParenthesis(list: string[], start: number): number {
  let depth = 0;
  for (let index = start; index < list.length; index++) {
    if (list[index] === "(") depth++;
    if (list[index] === ")" && --depth === 0) return index;
  }
  throw new Error("unbalanced D1 SQL parentheses");
}

function afterCteName(list: string[], index: number): number | undefined {
  let cursor = list[index] === "(" ? closeParenthesis(list, index) + 1 : index;
  if (list[cursor++] !== "as") return;
  if (list[cursor] === "not") cursor++;
  if (list[cursor] === "materialized") cursor++;
  return list[cursor] === "(" ? closeParenthesis(list, cursor) + 1 : undefined;
}

function* ctesFollowing(list: string[], index: number) {
  let cursor = list[index] === "recursive" ? index + 1 : index;
  do {
    const name = list[cursor];
    if (!name || !identifier.test(name)) return;
    const end = afterCteName(list, cursor + 1);
    if (end === undefined) return;
    yield bare(name);
    cursor = end;
  } while (list[cursor++] === ",");
}

function cteNames(list: string[]): Set<string> {
  return new Set(
    list.flatMap((token, index) => (token === "with" ? [...ctesFollowing(list, index + 1)] : [])),
  );
}

function updateTarget(list: string[], index: number): number | undefined {
  const previous = list[index - 1];
  if (previous === "do" || previous === "on") return;
  const hasConflict = list[index + 1] === "or" && conflict.has(list[index + 2] ?? "");
  return index + (hasConflict ? 3 : 1);
}

function writeTarget(list: string[], index: number): number | undefined {
  const next = list[index + 1];
  switch (list[index]) {
    case "delete":
      return next === "from" ? index + 2 : undefined;
    case "update":
      return updateTarget(list, index);
    case "insert":
    case "replace": {
      const into = next === "or" ? index + 3 : index + 1;
      return list[into] === "into" ? into + 1 : undefined;
    }
  }
  return undefined;
}

function tableAt(list: string[], index: number): string {
  const tableIndex = list[index + 1] === "." ? index + 2 : index;
  const token = list[tableIndex];
  if (!token || !identifier.test(token)) {
    throw new Error(
      `cannot determine D1 SQL table near "${list.slice(Math.max(0, index - 3), index + 2).join(" ")}"`,
    );
  }
  return bare(token);
}

export function sqlAccesses(sql: string): TableAccess[] {
  const list = tokens(sql);
  const ctes = cteNames(list);
  const accesses = new Map<string, TableAccess>();
  function add(kind: TableAccess["kind"], table: string) {
    accesses.set(`${kind}:${table}`, { kind, table });
  }
  function read(index: number): void {
    if (list[index] === "(") return;
    const table = tableAt(list, index);
    if (ctes.has(table) || (list[index + 1] === "(" && tableFunctions.has(table))) return;
    add("reads", table);
  }
  function inspect(token: string, index: number): void {
    if ((token === "from" || token === "join") && list[index - 1] !== "delete") read(index + 1);
    const target = writeTarget(list, index);
    if (target !== undefined) add("writes", tableAt(list, target));
  }

  list.forEach(inspect);
  return [...accesses.values()];
}

export function d1Triggers(migrations: readonly string[]): Map<string, TableAccess[]> {
  const database = new DatabaseSync(":memory:");
  try {
    for (const migration of migrations) database.exec(migration);
    const rows = database
      .prepare("SELECT tbl_name, sql FROM sqlite_schema WHERE type = 'trigger'")
      .all();
    const triggers = new Map<string, TableAccess[]>();
    for (const { tbl_name, sql } of rows) {
      if (typeof tbl_name !== "string" || typeof sql !== "string")
        throw new Error("Invalid SQLite trigger metadata");
      const begin = /\bBEGIN\b/i.exec(sql);
      if (!begin) throw new Error(`Missing trigger body for ${tbl_name}`);
      const writes = sqlAccesses(sql.slice(begin.index + begin[0].length)).filter(
        ({ kind }) => kind === "writes",
      );
      triggers.set(tbl_name, [...(triggers.get(tbl_name) ?? []), ...writes]);
    }
    return triggers;
  } finally {
    database.close();
  }
}

export function expandTriggers(
  access: TableAccess,
  triggers: ReadonlyMap<string, readonly TableAccess[]>,
): TableAccess[] {
  if (access.kind === "reads") return [access];
  const written = new Map<string, TableAccess>([[access.table, access]]);
  for (const { table } of written.values()) {
    for (const write of triggers.get(table) ?? []) written.set(write.table, write);
  }
  return [...written.values()];
}
