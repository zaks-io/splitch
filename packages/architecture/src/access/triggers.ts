import { DatabaseSync } from "node:sqlite";
import {
  bare,
  sqlAccesses,
  type TableAccess,
  type TableWrite,
  tableAccessKey,
  tokens,
} from "./sql";

interface Trigger {
  event: TableWrite["event"];
  columns?: readonly string[];
  writes: readonly TableWrite[];
}

export type D1Triggers = ReadonlyMap<string, readonly Trigger[]>;

function eventIndex(list: string[]) {
  let cursor = list.indexOf("trigger") + 1;
  if (list[cursor] === "if") cursor += 3;
  cursor += list[cursor + 1] === "." ? 3 : 1;
  if (["before", "after"].includes(list[cursor] ?? "")) cursor++;
  if (list[cursor] === "instead" && list[cursor + 1] === "of") cursor += 2;
  return cursor;
}

function parseTrigger(table: string, sql: string): Trigger {
  const list = tokens(sql);
  const cursor = eventIndex(list) + 1;
  const event = list[cursor - 1];
  if (event !== "insert" && event !== "update" && event !== "delete") {
    throw new Error(`Cannot determine trigger event for ${table}`);
  }
  const on = list.indexOf("on", cursor);
  const begin = list.indexOf("begin", on + 1);
  if (on < 0 || begin < 0) throw new Error(`Cannot determine trigger body for ${table}`);
  const columns =
    list[cursor] === "of"
      ? list
          .slice(cursor + 1, on)
          .filter((key) => key !== ",")
          .map(bare)
      : undefined;
  // A WHEN predicate depends on row values, so its body may run for any matching statement.
  const writes = sqlAccesses(list.slice(begin + 1).join(" ")).filter(
    (access) => access.kind === "writes",
  );
  return { event, columns, writes };
}

export function d1Triggers(migrations: readonly string[]): D1Triggers {
  const database = new DatabaseSync(":memory:");
  try {
    for (const migration of migrations) database.exec(migration);
    const rows = database
      .prepare("SELECT tbl_name, sql FROM sqlite_schema WHERE type = 'trigger'")
      .all();
    const triggers = new Map<string, Trigger[]>();
    for (const { tbl_name, sql } of rows) {
      if (typeof tbl_name !== "string" || typeof sql !== "string")
        throw new Error("Invalid SQLite trigger metadata");
      const table = tbl_name.toLowerCase();
      const parsed = parseTrigger(table, sql);
      triggers.set(table, [...(triggers.get(table) ?? []), parsed]);
    }
    return triggers;
  } finally {
    database.close();
  }
}

function matches(trigger: Trigger, write: TableWrite): boolean {
  if (trigger.event !== write.event) return false;
  // An opaque SET payload may update any column named by the trigger.
  return (
    !trigger.columns ||
    !write.columns ||
    trigger.columns.some((column) => write.columns?.includes(column))
  );
}

export function expandTriggers(access: TableAccess, triggers: D1Triggers): TableAccess[] {
  if (access.kind === "reads") return [access];
  const visited = new Map([[tableAccessKey(access), access]]);
  for (const write of visited.values()) {
    const matching = (triggers.get(write.table) ?? []).filter((trigger) => matches(trigger, write));
    for (const next of matching.flatMap(({ writes }) => writes)) {
      visited.set(tableAccessKey(next), next);
    }
  }
  return [...visited.values()];
}
