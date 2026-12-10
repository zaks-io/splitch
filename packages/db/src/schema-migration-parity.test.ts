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
});
