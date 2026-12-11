-- Flag creation and Run Start commit outside the per-Environment Config Store.
-- Record their work in the same D1 batch. A Start replaces only its own
-- Experiment's pending work; Flag creates coalesce by Environment.
CREATE TABLE environment_snapshot_publications (
  app_id TEXT NOT NULL,
  environment_id TEXT NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  target_id TEXT NOT NULL,
  kind TEXT NOT NULL CONSTRAINT environment_snapshot_publications_kind CHECK (kind IN ('environment', 'experiment')),
  version INTEGER NOT NULL,
  due_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (app_id, environment_id, kind, target_id)
);
--> statement-breakpoint
CREATE INDEX environment_snapshot_publications_due
  ON environment_snapshot_publications(due_at, app_id, environment_id);
--> statement-breakpoint
CREATE INDEX environment_snapshot_publications_environment ON environment_snapshot_publications(environment_id);
--> statement-breakpoint
-- The reset installs its D1 fence before listing Environments and credentials.
-- An Environment that already committed can only mint credentials before the
-- fence or after release. Both Environment kinds share the INSERT fence.
CREATE TRIGGER identity_reset_fence_environment_insert BEFORE INSERT ON environments
WHEN EXISTS (SELECT 1 FROM run_start_resets WHERE app_id = NEW.app_id AND blocked = 1)
BEGIN
  SELECT RAISE(ABORT, 'APP_IDENTITY_RESET_IN_PROGRESS');
END;
--> statement-breakpoint
CREATE TRIGGER identity_reset_fence_api_key_insert BEFORE INSERT ON api_keys
WHEN NEW.revoked_at IS NULL AND EXISTS (
  SELECT 1 FROM run_start_resets WHERE app_id = NEW.app_id AND blocked = 1
)
BEGIN
  SELECT RAISE(ABORT, 'APP_IDENTITY_RESET_IN_PROGRESS');
END;
--> statement-breakpoint
CREATE TRIGGER identity_reset_fence_client_key_insert BEFORE INSERT ON client_keys
WHEN NEW.revoked_at IS NULL AND EXISTS (
  SELECT 1 FROM run_start_resets WHERE app_id = NEW.app_id AND blocked = 1
)
BEGIN
  SELECT RAISE(ABORT, 'APP_IDENTITY_RESET_IN_PROGRESS');
END;
