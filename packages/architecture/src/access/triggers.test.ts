import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { d1Access } from "./d1";
import { calleeName, sourceProgram } from "./program";
import { sqlAccesses } from "./sql";
import { d1Triggers, expandTriggers } from "./triggers";

const triggers = d1Triggers([
  `CREATE TABLE configs (id TEXT, label TEXT, config_version INTEGER);
   CREATE TABLE history (id TEXT, version INTEGER);
   CREATE TABLE obsolete (id TEXT);
   CREATE TABLE outbox (id TEXT);
   CREATE TRIGGER configs_changed AFTER INSERT ON configs
   BEGIN INSERT INTO obsolete VALUES (new.id); END;`,
  `DROP TRIGGER configs_changed;
   CREATE TRIGGER configs_changed AFTER UPDATE OF config_version ON configs
   WHEN new.config_version > old.config_version
   BEGIN UPDATE history SET version = new.config_version WHERE id = new.id; END;
   CREATE TRIGGER history_inserted AFTER INSERT ON history
   BEGIN INSERT INTO obsolete VALUES (new.id); END;
   CREATE TRIGGER history_changed AFTER UPDATE OF version ON history
   BEGIN INSERT INTO outbox VALUES (new.id); END;`,
]);

function writesFor(sql: string) {
  return sqlAccesses(sql)
    .flatMap((access) => expandTriggers(access, triggers))
    .map(({ table }) => table);
}

describe("D1 triggers", () => {
  it("ignores UPDATE triggers for insert-only writes", () => {
    expect(writesFor("INSERT INTO configs VALUES (?, ?, ?)")).toEqual(["configs"]);
  });

  it("ignores UPDATE OF triggers when the SET clause only changes other columns", () => {
    expect(writesFor("UPDATE configs SET label = lower(?)")).toEqual(["configs"]);
  });

  it("includes a trigger when SET mentions its column and preserves the event along the chain", () => {
    expect(writesFor(`UPDATE configs AS c SET (label, "config_version") = (?, ?)`)).toEqual([
      "configs",
      "history",
      "outbox",
    ]);
  });

  it("treats the conflict branch of an upsert as an UPDATE", () => {
    expect(
      writesFor(
        "INSERT INTO configs VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET config_version = ?",
      ),
    ).toEqual(["configs", "configs", "history", "outbox"]);
  });

  it("uses Drizzle set keys and scoped update payloads as SQL column names", () => {
    const fixture = {
      "drizzle-orm/index.ts": `
        export declare function update(table: unknown): { set(payload: unknown): object };
      `,
      "db/repo/scoped-table.ts": `
        export type ScopedTable<T> = {
          update(scope: string, payload: Partial<T>): object;
        } & { scope: string };
      `,
      "db/repo/index.ts": `
        import * as db from "../../drizzle-orm/index";
        import type { ScopedTable } from "./scoped-table";
        const configs = {
          _: { name: "configs" },
          label: { _: {name: "label"} },
          configVersion: { _: {name: "config_version"} },
        } as const;
        declare const scoped: ScopedTable<typeof configs>;
        export function createRepository() {
          return {
            changeLabel() { db.update(configs).set({label: "label"}); },
            changeVersion() { scoped.update("scope", {configVersion: 2}); },
            changeOpaque(payload: unknown) { db.update(configs).set(payload); },
            changeExtended(bump: boolean) {
              const patch: Record<string, unknown> = { label: "label" };
              if (bump) patch.configVersion = 2;
              db.update(configs).set(patch);
            },
            changeAssigned() {
              const patch = {};
              Object.assign(patch, { configVersion: 3 });
              scoped.update("scope", patch);
            },
          };
        }
      `,
      "worker.ts": `
        import { createRepository } from "./db/repo/index";
        const repo = createRepository();
        repo.changeLabel();
        repo.changeVersion();
        repo.changeOpaque({});
        repo.changeExtended(true);
        repo.changeAssigned();
      `,
    };
    const program = sourceProgram(
      new Map(Object.entries(fixture).map(([file, source]) => [resolve("fixtures", file), source])),
    );
    const access = d1Access(program, "/db/repo/");
    function tables(method: string) {
      const call = program.calls.find(({ expression }) => calleeName(expression) === method);
      if (!call) throw new Error(`Missing fixture call to ${method}`);
      return access
        .facade(call)
        ?.flatMap(({ access }) => expandTriggers(access, triggers))
        .map(({ table }) => table);
    }
    expect(tables("changeLabel")).toEqual(["configs"]);
    expect(tables("changeVersion")).toEqual(["configs", "history", "outbox"]);
    expect(tables("changeOpaque")).toEqual(["configs", "history", "outbox"]);
    // A literal filled in after its declaration may set the trigger column.
    expect(tables("changeExtended")).toEqual(["configs", "history", "outbox"]);
    expect(tables("changeAssigned")).toEqual(["configs", "history", "outbox"]);
  });
});
