import { isNull } from "drizzle-orm";
import { sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import { createLocalD1 } from "./repo/test-d1-pool";
// biome-ignore lint/performance/noNamespaceImport: the check is "every table", so it needs the whole table namespace as one object rather than a hand-kept list that would drift the same way the indexes did.
import * as schema from "./schema/index";
import { compareSchemas } from "./schema-migration-parity-diff";
import { extractAppliedSchema, extractDeclaredSchema } from "./schema-migration-parity-extract";

/**
 * The migration set is hand-authored, so the Drizzle table definitions are a
 * second copy of the same truth rather than the thing that generates them.
 * Nothing else compares the two end-to-end across tables, columns, primary
 * keys, foreign keys, and indexes.
 */
describe("Drizzle schema against the applied migrations", () => {
  it("matches every live D1 table, column, primary key, foreign key, and index", async () => {
    const local = await createLocalD1();
    try {
      const declared = extractDeclaredSchema(schema);
      const applied = await extractAppliedSchema(local.d1);

      expect(Object.keys(applied).length).toBeGreaterThan(0);
      // Guard against vacuous parity if either extractor stops collecting metadata.
      expect(applied.org_memberships?.primaryKey).toEqual(["org_id", "user_id"]);
      expect(applied.targeting_rules?.foreignKeys).toContainEqual({
        table: "segments",
        columns: ["app_id", "segment_id"],
        foreignColumns: ["app_id", "id"],
        onDelete: "RESTRICT",
      });
      expect(applied.personal_access_token_rotations?.foreignKeys).toContainEqual({
        table: "personal_access_tokens",
        columns: ["token_id"],
        foreignColumns: ["id"],
        onDelete: "CASCADE",
      });
      expect(applied.client_keys?.indexes).toContainEqual({
        name: "client_keys_active_env_unique",
        columns: ["app_id", "environment_id"],
        unique: true,
        partial: true,
        where: "revoked_at is null",
      });
      expect(applied.control_plane_audit_events?.inlineUniqueConstraints).toContainEqual([
        "event_id",
      ]);

      expect(compareSchemas(declared, applied)).toEqual({
        declaredOnlyTables: [],
        appliedOnlyTables: [],
        tables: {},
      });
    } finally {
      await local.dispose();
    }
  });

  it("detects drifted partial-index predicates and undeclared generated columns in live D1", async () => {
    const local = await createLocalD1();
    const probeTable = sqliteTable(
      "__parity_probe",
      {
        id: text("id").primaryKey(),
        key: text("key").notNull(),
        revokedAt: text("revoked_at"),
      },
      (t) => [uniqueIndex("__parity_probe_active_idx").on(t.key).where(isNull(t.revokedAt))],
    );

    try {
      await local.d1
        .prepare(
          "CREATE TABLE __parity_probe (id TEXT PRIMARY KEY NOT NULL, key TEXT NOT NULL, revoked_at TEXT, normalized_key TEXT GENERATED ALWAYS AS (lower(key)) VIRTUAL)",
        )
        .run();
      await local.d1
        .prepare(
          "CREATE UNIQUE INDEX __parity_probe_active_idx ON __parity_probe (key) WHERE revoked_at IS NOT NULL",
        )
        .run();

      const declared = extractDeclaredSchema({ probeTable });
      const appliedAll = await extractAppliedSchema(local.d1);
      const appliedProbe = appliedAll.__parity_probe;
      expect(appliedProbe).toBeDefined();
      if (!appliedProbe) return;

      const drift = compareSchemas(declared, { __parity_probe: appliedProbe });
      expect(drift.tables.__parity_probe?.indexes?.mismatched).toEqual([
        expect.objectContaining({
          name: "__parity_probe_active_idx",
          declared: expect.objectContaining({ where: "revoked_at is null" }),
          applied: expect.objectContaining({ where: "revoked_at is not null" }),
        }),
      ]);
      expect(drift.tables.__parity_probe?.columns?.appliedOnly).toEqual([
        { name: "normalized_key", type: "text", notNull: false },
      ]);
    } finally {
      await local.d1.prepare("DROP TABLE IF EXISTS __parity_probe").run();
      await local.dispose();
    }
  });
});
