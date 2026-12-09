-- Tracks which Environments have started versioned snapshot publication so
-- deletion enqueues KV/DO cleanup. Snapshot size enforcement lives in the
-- application write path (measuring the serialized TypeScript snapshot).
CREATE TABLE environment_snapshot_state (
  environment_id TEXT PRIMARY KEY NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  publication_started INTEGER NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE environment_snapshot_deletions (
  app_id TEXT NOT NULL,
  environment_id TEXT NOT NULL,
  queued_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (app_id, environment_id)
);
--> statement-breakpoint
CREATE INDEX environment_snapshot_deletions_order
  ON environment_snapshot_deletions(queued_at, app_id, environment_id);
--> statement-breakpoint
CREATE INDEX environment_snapshot_running_experiment
  ON experiments(app_id, environment_id, flag_id) WHERE status = 'running';
--> statement-breakpoint
CREATE INDEX environment_snapshot_targeting_segment
  ON targeting_rules(app_id, segment_id) WHERE segment_id IS NOT NULL;
--> statement-breakpoint
CREATE TRIGGER environment_snapshot_enqueue_deletion BEFORE DELETE ON environments
WHEN EXISTS (
  SELECT 1 FROM environment_snapshot_state
  WHERE environment_id = OLD.id AND publication_started = 1
)
BEGIN
  INSERT OR IGNORE INTO environment_snapshot_deletions (app_id, environment_id)
  VALUES (OLD.app_id, OLD.id);
END;
