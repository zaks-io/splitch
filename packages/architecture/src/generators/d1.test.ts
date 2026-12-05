import { sql } from "drizzle-orm";
import { getTableConfig, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import { uniqueKeys } from "./d1";

function keysOf(table: Parameters<typeof getTableConfig>[0], name: string): string[] {
  const config = getTableConfig(table);
  const column = config.columns.find((candidate) => candidate.name === name);
  if (column === undefined) throw new Error(`no column ${name}`);
  return uniqueKeys(column, config);
}

describe("D1 unique keys", () => {
  it("attributes an expression unique index to the columns it reads", () => {
    const table = sqliteTable("orgs", { id: text("id"), name: text("name") }, (t) => [
      uniqueIndex("orgs_name_ci").on(sql`lower(${t.name})`),
    ]);
    expect(keysOf(table, "name")).toEqual(["unique (expression)"]);
    expect(keysOf(table, "id")).toEqual([]);
  });

  it("fails on a unique expression that reads no column", () => {
    const table = sqliteTable("orgs", { id: text("id") }, () => [
      uniqueIndex("orgs_constant").on(sql`1`),
    ]);
    expect(() => keysOf(table, "id")).toThrow(
      "unique index orgs_constant has an expression the D1 generator cannot attribute",
    );
  });
});
