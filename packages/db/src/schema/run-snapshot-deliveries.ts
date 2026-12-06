import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { runs } from "./experiments";

export const runSnapshotDeliveries = sqliteTable(
  "run_snapshot_deliveries",
  {
    runId: text("run_id")
      .primaryKey()
      .references(() => runs.id, { onDelete: "cascade" }),
    appId: text("app_id").notNull(),
    environmentId: text("environment_id").notNull(),
    experimentId: text("experiment_id").notNull(),
    payload: text("payload").notNull(),
    attempt: integer("attempt").notNull().default(0),
    // Next retry or lease expiry. NULL means the retry budget is exhausted.
    dueAt: text("due_at"),
  },
  (t) => [
    index("run_snapshot_deliveries_due_idx")
      .on(t.dueAt, t.runId)
      .where(sql`${t.dueAt} IS NOT NULL`),
    index("run_snapshot_deliveries_app_idx").on(t.appId),
    check(
      "run_snapshot_delivery_payload_scope",
      sql`json_extract(${t.payload}, '$.run_id') IS ${t.runId}
        AND json_extract(${t.payload}, '$.app_id') IS ${t.appId}
        AND json_extract(${t.payload}, '$.environment_id') IS ${t.environmentId}
        AND json_extract(${t.payload}, '$.experiment_id') IS ${t.experimentId}`,
    ),
  ],
);
