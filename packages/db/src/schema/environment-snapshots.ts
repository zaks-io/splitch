import { sql } from "drizzle-orm";
import { check, index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { environments } from "./identity";

export const environmentSnapshotTotals = sqliteTable("environment_snapshot_totals", {
  environmentId: text("environment_id")
    .primaryKey()
    .notNull()
    .references(() => environments.id, { onDelete: "cascade" }),
  envelopeBytes: integer("envelope_bytes").notNull(),
  payloadBytes: integer("payload_bytes").notNull().default(0),
  flagCount: integer("flag_count").notNull().default(0),
  experimentCount: integer("experiment_count").notNull().default(0),
  runCount: integer("run_count").notNull().default(0),
  publicationStarted: integer("publication_started").notNull().default(0),
});

export const environmentSnapshotFlagSizes = sqliteTable(
  "environment_snapshot_flag_sizes",
  {
    environmentId: text("environment_id")
      .notNull()
      .references(() => environments.id, { onDelete: "cascade" }),
    flagId: text("flag_id").notNull(),
    payloadBytes: integer("payload_bytes").notNull(),
    experimentCount: integer("experiment_count").notNull(),
    runCount: integer("run_count").notNull(),
  },
  (t) => [primaryKey({ columns: [t.environmentId, t.flagId] })],
);

/** Holds scope until external storage acknowledges the D1 deletion. */
export const environmentSnapshotDeletions = sqliteTable(
  "environment_snapshot_deletions",
  {
    appId: text("app_id").notNull(),
    environmentId: text("environment_id").notNull(),
    queuedAt: integer("queued_at").notNull().default(sql`(unixepoch())`),
  },
  (t) => [
    primaryKey({ columns: [t.appId, t.environmentId] }),
    index("environment_snapshot_deletions_order").on(t.queuedAt, t.appId, t.environmentId),
  ],
);

export const environmentSnapshotPublications = sqliteTable(
  "environment_snapshot_publications",
  {
    appId: text("app_id").notNull(),
    environmentId: text("environment_id")
      .notNull()
      .references(() => environments.id, { onDelete: "cascade" }),
    targetId: text("target_id").notNull(),
    kind: text("kind", { enum: ["environment", "experiment"] }).notNull(),
    version: integer("version").notNull(),
    dueAt: integer("due_at").notNull().default(sql`(unixepoch())`),
  },
  (t) => [
    primaryKey({ columns: [t.appId, t.environmentId, t.kind, t.targetId] }),
    check(
      "environment_snapshot_publications_kind",
      sql`${t.kind} IN ('environment', 'experiment')`,
    ),
    index("environment_snapshot_publications_due").on(t.dueAt, t.appId, t.environmentId),
    index("environment_snapshot_publications_environment").on(t.environmentId),
  ],
);
