import { resolve } from "node:path";
import { sql } from "drizzle-orm";
import { getTableConfig, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import { uniqueKeys } from "../generators/d1";
import { d1Access } from "./d1";
import { calleeName, sourceProgram } from "./program";
import { sqlAccesses } from "./sql";

const fixture = (files: Record<string, string>) =>
  sourceProgram(
    new Map(Object.entries(files).map(([name, text]) => [resolve("fixtures", name), text])),
  );

describe("D1 access", () => {
  it("summarizes a facade method through a helper's table parameter", () => {
    const repo = `
      interface D1Database { prepare(query: string): unknown }
      function drop(db: D1Database, table: "events" | "visitors") {
        db.prepare(\`DELETE FROM \${table} WHERE id IN (SELECT id FROM expired)\`);
      }
      export const createRepository = (db: D1Database) => ({
        deleteEvents() { drop(db, "events"); },
        deleteVisitors() { drop(db, "visitors"); },
      });
    `;
    const program = fixture({
      "db/repo/index.ts": repo,
      "worker.ts": `
        import { createRepository } from "./db/repo/index";
        declare const db: Parameters<typeof createRepository>[0];
        createRepository(db).deleteEvents();
      `,
    });
    const call = program.calls.find(({ expression }) => calleeName(expression) === "deleteEvents");
    if (!call) throw new Error("Missing fixture facade call");
    expect(
      d1Access(program, "/db/repo/")
        .facade(call)
        ?.map(({ access }) => access),
    ).toEqual([
      { kind: "writes", table: "events", event: "delete" },
      { kind: "reads", table: "expired" },
    ]);
  });

  it("derives each known SQL alternative and reports an unknown one", () => {
    const program = fixture({
      "db/repo/index.ts": `
        interface D1Database { prepare(query: string): unknown }
        export const createRepository = (db: D1Database) => ({
          deleteKnown(flag: boolean) {
            db.prepare(flag ? "DELETE FROM events" : "DELETE FROM visitors");
          },
          deleteFiltered(flag: boolean, predicate: string) {
            db.prepare(flag ? "DELETE FROM events" : "DELETE FROM visitors WHERE " + predicate);
          },
        });
      `,
      "worker.ts": `
        import { createRepository } from "./db/repo/index";
        declare const db: Parameters<typeof createRepository>[0];
        const repo = createRepository(db);
        repo.deleteKnown(true);
        repo.deleteFiltered(true, "id = ?");
      `,
    });
    const access = d1Access(program, "/db/repo/");
    const facade = (method: string) => {
      const call = program.calls.find(({ expression }) => calleeName(expression) === method);
      if (!call) throw new Error(`Missing fixture call to ${method}`);
      return access.facade(call)?.map(({ access }) => access.table);
    };
    expect(facade("deleteKnown")).toEqual(["events", "visitors"]);
    expect(() => facade("deleteFiltered")).toThrow(/cannot determine D1 SQL statement/);
  });

  it("ignores CTE names and distinguishes the write target from input tables", () => {
    expect(
      sqlAccesses(`
      WITH expired AS (SELECT id FROM "pending"), second AS (SELECT id FROM expired)
      DELETE FROM \`events\` WHERE id IN (SELECT id FROM second JOIN limits USING (id));
    `),
    ).toEqual([
      { kind: "reads", table: "pending" },
      { kind: "writes", table: "events", event: "delete" },
      { kind: "reads", table: "limits" },
    ]);
    expect(() => sqlAccesses("UPDATE ? SET value = ?")).toThrow("cannot determine D1 SQL table");
  });

  const facetRepo = `
    interface D1Database { prepare(query: string): unknown }
    export function createRepository(db: D1Database) {
      return {
        identity: {
          deleteDeviceRefreshSession(hash: string) {
            db.prepare("DELETE FROM device_refresh_sessions WHERE hash = ?");
          },
        },
      };
    }
  `;
  const narrowStore = `
    interface Del { deleteDeviceRefreshSession(hash: string): void }
  `;

  it("resolves a Repository facet passed through a narrow interface, field, and wrapper", () => {
    const program = fixture({
      "db/repo/index.ts": facetRepo,
      "worker.ts": `
        import { createRepository } from "./db/repo/index";
        declare const db: Parameters<typeof createRepository>[0];
        ${narrowStore}
        function wrap(repo: { identity: Del }): Del { return repo.identity; }
        class Component {
          constructor(private readonly store: Del) {}
          clear() {
            const alias = this.store;
            alias.deleteDeviceRefreshSession("hash");
          }
        }
        const repo = createRepository(db);
        new Component(wrap(repo)).clear();
      `,
    });
    const call = program.calls.find(
      ({ expression }) => calleeName(expression) === "deleteDeviceRefreshSession",
    );
    if (!call) throw new Error("Missing fixture facade call");
    expect(
      d1Access(program, "/db/repo/")
        .facade(call)
        ?.map(({ access }) => access),
    ).toEqual([{ kind: "writes", table: "device_refresh_sessions", event: "delete" }]);
  });

  it("reports a narrow Repository interface with no resolvable origin", () => {
    const program = fixture({
      "db/repo/index.ts": facetRepo,
      "worker.ts": `
        ${narrowStore}
        declare const store: Del;
        store.deleteDeviceRefreshSession("hash");
      `,
    });
    const call = program.calls.find(
      ({ expression }) => calleeName(expression) === "deleteDeviceRefreshSession",
    );
    if (!call) throw new Error("Missing fixture facade call");
    expect(() => d1Access(program, "/db/repo/").facade(call)).toThrow(
      /cannot resolve D1 Repository binding/,
    );
  });
});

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
