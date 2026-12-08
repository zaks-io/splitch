export interface TableWrite {
  kind: "writes";
  table: string;
  event: "insert" | "delete" | "update";
  columns?: readonly string[];
}

export type TableAccess = { kind: "reads"; table: string } | TableWrite;

export function tableAccessKey(access: TableAccess): string {
  if (access.kind === "reads") return `reads:${access.table}`;
  return JSON.stringify([access.table, access.event, access.columns && [...access.columns].sort()]);
}

const sqlToken =
  /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`[^`]*`|\[[^\]]*\]|[\w$]+|\?|[^\s]/g;
const identifier = /^(?:[a-z_]\w*|["`[][\w$]+["`\]])$/i;
const conflict = new Set(["abort", "fail", "ignore", "replace", "rollback"]);
const tableFunctions = new Set(["json_each", "json_tree", "jsonb_each", "jsonb_tree"]);

export function tokens(sql: string): string[] {
  return (sql.match(sqlToken) ?? [])
    .filter((token) => !/^(?:--|\/\*)/.test(token))
    .map((token) => token.toLowerCase());
}

export function bare(token: string): string {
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

function assignmentKeys(list: string[], start: number) {
  const tuple = list[start] === "(";
  const end = tuple ? closeParenthesis(list, start) : start + 1;
  const keys = list.slice(start + Number(tuple), end).filter((key) => key !== ",");
  const equals = end + Number(tuple);
  if (!keys.length || keys.some((key) => !identifier.test(key)) || list[equals] !== "=") return;
  return { keys: keys.map(bare), value: equals + 1 };
}

const afterAssignment = new Set([",", "where", "from", "returning", "order", "limit", "on", ";"]);

function assignmentEnd(list: string[], start: number) {
  let cursor = start;
  while (cursor < list.length) {
    const token = list[cursor] ?? "";
    if (afterAssignment.has(token)) break;
    cursor = token === "(" ? closeParenthesis(list, cursor) + 1 : cursor + 1;
  }
  return cursor;
}

function assignments(list: string[], start: number): string[] | undefined {
  if (list[start] !== "set") return;
  const columns: string[] = [];
  let cursor = start + 1;
  while (cursor < list.length) {
    const assignment = assignmentKeys(list, cursor);
    if (!assignment) return;
    columns.push(...assignment.keys);
    cursor = assignmentEnd(list, assignment.value);
    if (list[cursor++] !== ",") return columns;
  }
  return undefined;
}

function update(list: string[], table: string, set: number): TableWrite {
  const columns = assignments(list, set);
  return { kind: "writes", table, event: "update", columns };
}

function writeAt(
  list: string[],
  index: number,
  inserted: string | undefined,
): TableWrite | undefined {
  const token = list[index];
  if (inserted && token === "update" && list[index - 1] === "do") {
    return update(list, inserted, index + 1);
  }
  const target = writeTarget(list, index);
  if (target === undefined) return;
  const table = tableAt(list, target);
  if (token === "update") {
    const next = target + (list[target + 1] === "." ? 3 : 1);
    return update(list, table, next + (list[next] === "as" ? 2 : 0));
  }
  return { kind: "writes", table, event: token === "delete" ? "delete" : "insert" };
}

export function sqlAccesses(sql: string): TableAccess[] {
  const list = tokens(sql);
  const ctes = cteNames(list);
  const accesses = new Map<string, TableAccess>();
  let inserted: string | undefined;
  function add(access: TableAccess) {
    accesses.set(tableAccessKey(access), access);
  }
  function read(index: number): void {
    if (list[index] === "(") return;
    const table = tableAt(list, index);
    if (ctes.has(table) || (list[index + 1] === "(" && tableFunctions.has(table))) return;
    add({ kind: "reads", table });
  }
  function inspect(token: string, index: number): void {
    if (token === ";") inserted = undefined;
    if ((token === "from" || token === "join") && list[index - 1] !== "delete") read(index + 1);
    const write = writeAt(list, index, inserted);
    if (!write) return;
    if (write.event === "insert") inserted = write.table;
    add(write);
  }

  list.forEach(inspect);
  return [...accesses.values()];
}
