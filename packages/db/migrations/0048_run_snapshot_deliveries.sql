-- Preserve pending deliveries before rebuilding runs. Dropping runs cascades to this table.
CREATE TABLE run_snapshot_deliveries (
  run_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  app_id TEXT NOT NULL,
  environment_id TEXT NOT NULL,
  experiment_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 0,
  due_at TEXT NOT NULL,
  CONSTRAINT run_snapshot_delivery_payload_scope CHECK (
    json_extract(payload, '$.run_id') IS run_id
    AND json_extract(payload, '$.app_id') IS app_id
    AND json_extract(payload, '$.environment_id') IS environment_id
    AND json_extract(payload, '$.experiment_id') IS experiment_id
  )
);
--> statement-breakpoint
CREATE INDEX run_snapshot_deliveries_due_idx
  ON run_snapshot_deliveries (due_at, run_id);
--> statement-breakpoint
CREATE INDEX run_snapshot_deliveries_app_idx ON run_snapshot_deliveries (app_id);
--> statement-breakpoint
CREATE TABLE run_start_resets (
  app_id TEXT PRIMARY KEY NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  reset_id TEXT NOT NULL,
  blocked INTEGER NOT NULL CONSTRAINT run_start_resets_blocked CHECK (blocked IN (0, 1))
);
