import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { stripSqlCommentsAndStrings, validateMigrationHygiene } from "./migration-hygiene-helpers";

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

  it("rejects duplicate numeric prefixes at or above 0048", () => {
    const violations = validateMigrationHygiene([
      { filename: "0048_first_change.sql", sql: "SELECT 1;" },
      { filename: "0048_second_change.sql", sql: "SELECT 1;" },
    ]);

    expect(violations).toEqual([
      expect.objectContaining({ rule: "duplicate-prefix", filename: "0048_first_change.sql" }),
      expect.objectContaining({ rule: "duplicate-prefix", filename: "0048_second_change.sql" }),
    ]);
  });

  it("rejects sneaking a new duplicate into a legacy prefix allowlist", () => {
    const violations = validateMigrationHygiene([
      { filename: "0046_convex_dormant_deployments.sql", sql: "SELECT 1;" },
      { filename: "0046_integration_delivery_schedule.sql", sql: "SELECT 1;" },
      { filename: "0046_extra_collision.sql", sql: "SELECT 1;" },
    ]);

    expect(violations.map((v) => v.rule)).toEqual([
      "duplicate-prefix",
      "duplicate-prefix",
      "duplicate-prefix",
    ]);
  });

  it("rejects executable CURRENT_TIMESTAMP in migrations >= 0048 while allowing comments", () => {
    const violations = validateMigrationHygiene([
      {
        filename: "0048_bad_timestamp.sql",
        sql: "CREATE TRIGGER t AFTER INSERT ON x BEGIN UPDATE y SET updated_at = CURRENT_TIMESTAMP; END;",
      },
      {
        filename: "0049_good_timestamp.sql",
        sql: [
          "-- Do not use CURRENT_TIMESTAMP; keep ISO 8601 UTC.",
          "/* Also ignore CURRENT_TIMESTAMP in block comments. */",
          "CREATE TRIGGER t2 AFTER INSERT ON x BEGIN",
          "  UPDATE y SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now');",
          "END;",
        ].join("\n"),
      },
    ]);

    expect(violations).toEqual([
      expect.objectContaining({ rule: "current-timestamp", filename: "0048_bad_timestamp.sql" }),
    ]);
  });

  it("rejects malformed migration filenames", () => {
    const violations = validateMigrationHygiene([
      { filename: "48_missing_padding.sql", sql: "SELECT 1;" },
      { filename: "0048-hyphens-not-allowed.sql", sql: "SELECT 1;" },
    ]);

    expect(violations.map((v) => v.rule)).toEqual(["invalid-filename", "invalid-filename"]);
  });

  it("strips SQL comments and string literals without breaking on apostrophes inside comments", () => {
    const stripped = stripSqlCommentsAndStrings(
      "-- don't use CURRENT_TIMESTAMP\nSELECT 'CURRENT_TIMESTAMP', CURRENT_TIMESTAMP;",
    );
    expect(stripped).toContain("SELECT '', CURRENT_TIMESTAMP;");
  });
});
