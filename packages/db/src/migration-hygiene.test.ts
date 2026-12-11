import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { validateMigrationHygiene } from "./migration-hygiene-helpers";

const MIGRATIONS_DIR = path.join(fileURLToPath(new URL("../migrations", import.meta.url)));

describe("D1 migration hygiene", () => {
  it("enforces filename format, unique numeric prefixes (>= 0048), and ISO UTC timestamps on all repo migrations", () => {
    const sqlFiles = readdirSync(MIGRATIONS_DIR)
      .filter((entry) => entry.endsWith(".sql"))
      .sort()
      .map((filename) => ({
        filename,
        sql: readFileSync(path.join(MIGRATIONS_DIR, filename), "utf8"),
      }));

    expect(sqlFiles.length).toBeGreaterThan(0);
    expect(validateMigrationHygiene(sqlFiles)).toEqual([]);
  });
});
