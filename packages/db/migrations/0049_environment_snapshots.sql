-- One row per Flag Configuration and one total per Environment. Only the changed
-- Flag is measured during an edit. The size accounts for JSON array separators
-- and reserves the maximum safe-integer width for the Environment version.
CREATE TABLE environment_snapshot_totals (
  environment_id TEXT PRIMARY KEY NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  envelope_bytes INTEGER NOT NULL,
  payload_bytes INTEGER NOT NULL DEFAULT 0,
  flag_count INTEGER NOT NULL DEFAULT 0,
  experiment_count INTEGER NOT NULL DEFAULT 0,
  run_count INTEGER NOT NULL DEFAULT 0,
  publication_started INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT ENVIRONMENT_SNAPSHOT_TOO_LARGE CHECK (
    envelope_bytes + payload_bytes
    + max(0, flag_count - 1) + max(0, experiment_count - 1) + max(0, run_count - 1)
    <= 20971520
  )
);
--> statement-breakpoint
CREATE TABLE environment_snapshot_flag_sizes (
  environment_id TEXT NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
  flag_id TEXT NOT NULL,
  payload_bytes INTEGER NOT NULL,
  experiment_count INTEGER NOT NULL,
  run_count INTEGER NOT NULL,
  PRIMARY KEY (environment_id, flag_id)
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
-- Keep the component footprint aligned with buildEvaluationEnvironmentSnapshot.
-- Measure the payloads separately so SQL never constructs the full snapshot or a
-- Flag's concatenated arrays within a SQLite value.
CREATE VIEW environment_snapshot_flag_measurements AS
SELECT c.environment_id, c.flag_id,
  length(CAST(json_object(
    'id', f.id, 'key', f.key, 'environmentId', c.environment_id, 'experimentId', x.id,
    -- Reserve the wider boolean so the kill switch can disable a Flag at capacity.
    'enabled', json('false'),
    'defaultVariantId', c.default_variant_id, 'variants', json('[]'),
    'availableVariantNames', json('[]'), 'targetingRules', json('[]'), 'rollout', NULL,
    'updatedAt', c.updated_at
  ) AS BLOB))
  + length(CAST(json(c.available_variant_names) AS BLOB)) - 2
  + length(CAST(json(coalesce(c.rollout, 'null')) AS BLOB)) - 4
  + (SELECT coalesce(sum(
      length(CAST(json_object('id', v.id, 'name', v.name, 'value', NULL) AS BLOB)) - 4
      + length(CAST(json(v.value) AS BLOB))
      + CASE WHEN v.description <> '' THEN length(',"description":')
          + length(CAST(json_quote(v.description) AS BLOB)) ELSE 0 END
    ), 0) + max(0, count(*) - 1) FROM variants v WHERE v.flag_id = f.id)
  + (SELECT coalesce(sum(
      length(CAST(json_object('id', t.id, 'flagId', t.flag_id, 'priority', t.priority,
        'conditions', json('[]'), 'variantId', t.variant_id) AS BLOB))
      + length(CAST(json(t.conditions) AS BLOB)) - 2
      + length(CAST(json(coalesce(s.conditions, '[]')) AS BLOB)) - 2
      + CASE WHEN json(t.conditions) <> '[]' AND json(coalesce(s.conditions, '[]')) <> '[]'
          THEN 1 ELSE 0 END
      + CASE WHEN t.percentage_rollout IS NOT NULL THEN length(',"percentageRollout":')
          + length(CAST(json(t.percentage_rollout) AS BLOB)) ELSE 0 END
    ), 0) + max(0, count(*) - 1)
    FROM targeting_rules t LEFT JOIN segments s ON s.id = t.segment_id AND s.app_id = t.app_id
    WHERE t.app_id = c.app_id AND t.environment_id = c.environment_id AND t.flag_id = c.flag_id)
  + CASE WHEN x.id IS NOT NULL THEN length(CAST(json_object(
      'id', x.id, 'environmentId', x.environment_id, 'flagId', x.flag_id,
      'targetingKey', x.targeting_key_field, 'targetingKeyType', x.targeting_key_type,
      'status', x.status, 'liveRunId', x.live_run_id
    ) AS BLOB)) ELSE 0 END
  + CASE WHEN r.id IS NOT NULL THEN
      length(CAST(json_object(
        'id', r.id, 'experimentId', r.experiment_id, 'salt', r.salt, 'allocation', json('{}'),
        'variantSet', json('[]'), 'targetingRules', json('[]'), 'configHash', r.config_hash,
        'startedAt', r.started_at, 'runNumber', r.run_number
      ) AS BLOB)) - 6
      + length(CAST(json(r.allocation) AS BLOB)) + length(CAST(json(r.variant_set) AS BLOB))
      + length(CAST(json(r.targeting_rules) AS BLOB))
    ELSE 0 END AS payload_bytes,
  x.id IS NOT NULL AS experiment_count,
  r.id IS NOT NULL AS run_count
FROM flag_configs c
JOIN flags f ON f.app_id = c.app_id AND f.id = c.flag_id
LEFT JOIN experiments x ON x.app_id = c.app_id AND x.environment_id = c.environment_id
  AND x.flag_id = c.flag_id AND x.status = 'running'
LEFT JOIN runs r ON r.app_id = c.app_id AND r.environment_id = c.environment_id
  AND r.id = x.live_run_id;
--> statement-breakpoint
CREATE VIEW environment_snapshot_envelopes AS
SELECT id AS environment_id, length(CAST(json_object(
  'schemaVersion', 1, 'environmentVersion', 9007199254740991,
  'appId', app_id, 'environmentId', id,
  'flags', json('[]'), 'experiments', json('[]'), 'runs', json('[]')
) AS BLOB)) AS envelope_bytes
FROM environments;
--> statement-breakpoint
-- RAISE is required here: a caller's outer INSERT OR IGNORE must never
-- suppress a size refusal while allowing the configuration write to land.
CREATE TRIGGER environment_snapshot_size_guard BEFORE UPDATE ON environment_snapshot_totals
WHEN NEW.envelope_bytes + NEW.payload_bytes
  + max(0, NEW.flag_count - 1) + max(0, NEW.experiment_count - 1) + max(0, NEW.run_count - 1)
  > 20971520
BEGIN
  SELECT RAISE(ABORT, 'ENVIRONMENT_SNAPSHOT_TOO_LARGE');
END;
--> statement-breakpoint
CREATE TRIGGER environment_snapshot_size_add AFTER INSERT ON environment_snapshot_flag_sizes
BEGIN
  UPDATE environment_snapshot_totals SET
    payload_bytes = payload_bytes + NEW.payload_bytes,
    flag_count = flag_count + 1,
    experiment_count = experiment_count + NEW.experiment_count,
    run_count = run_count + NEW.run_count
  WHERE environment_id = NEW.environment_id;
END;
--> statement-breakpoint
CREATE TRIGGER environment_snapshot_size_update AFTER UPDATE ON environment_snapshot_flag_sizes
BEGIN
  UPDATE environment_snapshot_totals SET
    payload_bytes = payload_bytes + NEW.payload_bytes - OLD.payload_bytes,
    experiment_count = experiment_count + NEW.experiment_count - OLD.experiment_count,
    run_count = run_count + NEW.run_count - OLD.run_count
  WHERE environment_id = NEW.environment_id;
END;
--> statement-breakpoint
CREATE TRIGGER environment_snapshot_size_remove AFTER DELETE ON environment_snapshot_flag_sizes
BEGIN
  UPDATE environment_snapshot_totals SET
    payload_bytes = payload_bytes - OLD.payload_bytes,
    flag_count = flag_count - 1,
    experiment_count = experiment_count - OLD.experiment_count,
    run_count = run_count - OLD.run_count
  WHERE environment_id = OLD.environment_id;
END;
--> statement-breakpoint
-- Seed from the current committed data. An oversized legacy Environment fails
-- this migration before the Evaluation Worker switches to the versioned path.
INSERT INTO environment_snapshot_totals (environment_id, envelope_bytes)
SELECT environment_id, envelope_bytes FROM environment_snapshot_envelopes;
--> statement-breakpoint
INSERT INTO environment_snapshot_flag_sizes
SELECT * FROM environment_snapshot_flag_measurements;
--> statement-breakpoint
CREATE TRIGGER environment_snapshot_enqueue_deletion BEFORE DELETE ON environments
WHEN EXISTS (
  SELECT 1 FROM environment_snapshot_totals
  WHERE environment_id = OLD.id AND publication_started = 1
)
BEGIN
  INSERT OR IGNORE INTO environment_snapshot_deletions (app_id, environment_id)
  VALUES (OLD.app_id, OLD.id);
END;
--> statement-breakpoint
CREATE VIEW environment_snapshot_remeasure AS
SELECT environment_id, flag_id FROM environment_snapshot_flag_sizes WHERE 0;
--> statement-breakpoint
CREATE TRIGGER environment_snapshot_remeasure_flag INSTEAD OF INSERT ON environment_snapshot_remeasure
BEGIN
  INSERT INTO environment_snapshot_flag_sizes
  SELECT * FROM environment_snapshot_flag_measurements
  WHERE environment_id = NEW.environment_id AND flag_id = NEW.flag_id
  ON CONFLICT(environment_id, flag_id) DO UPDATE SET
    payload_bytes = excluded.payload_bytes,
    experiment_count = excluded.experiment_count,
    run_count = excluded.run_count;
END;
--> statement-breakpoint
CREATE TRIGGER environment_snapshot_config_insert AFTER INSERT ON flag_configs
BEGIN
  -- Initialize on the first Flag Configuration to preserve the Environment
  -- insert's D1 change count while old Workers are still running.
  INSERT INTO environment_snapshot_totals (environment_id, envelope_bytes)
  SELECT environment_id, envelope_bytes FROM environment_snapshot_envelopes
  WHERE environment_id = NEW.environment_id
    AND NOT EXISTS (SELECT 1 FROM environment_snapshot_totals WHERE environment_id = NEW.environment_id);
  INSERT INTO environment_snapshot_remeasure VALUES (NEW.environment_id, NEW.flag_id);
END;
--> statement-breakpoint
CREATE TRIGGER environment_snapshot_config_update
AFTER UPDATE OF enabled, available_variant_names, default_variant_id, rollout, updated_at ON flag_configs
BEGIN
  INSERT INTO environment_snapshot_remeasure VALUES (NEW.environment_id, NEW.flag_id);
END;
--> statement-breakpoint
CREATE TRIGGER environment_snapshot_config_delete AFTER DELETE ON flag_configs
BEGIN
  DELETE FROM environment_snapshot_flag_sizes WHERE environment_id = OLD.environment_id AND flag_id = OLD.flag_id;
END;
--> statement-breakpoint
CREATE TRIGGER environment_snapshot_flag_key_update AFTER UPDATE OF key ON flags
WHEN NEW.key IS NOT OLD.key
BEGIN
  INSERT INTO environment_snapshot_remeasure SELECT environment_id, flag_id FROM flag_configs WHERE flag_id = NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER environment_snapshot_variant_insert AFTER INSERT ON variants
BEGIN
  INSERT INTO environment_snapshot_remeasure SELECT environment_id, flag_id FROM flag_configs WHERE flag_id = NEW.flag_id;
END;
--> statement-breakpoint
CREATE TRIGGER environment_snapshot_variant_update AFTER UPDATE OF name, value, description ON variants
WHEN NEW.name IS NOT OLD.name OR NEW.value IS NOT OLD.value OR NEW.description IS NOT OLD.description
BEGIN
  INSERT INTO environment_snapshot_remeasure SELECT environment_id, flag_id FROM flag_configs WHERE flag_id = NEW.flag_id;
END;
--> statement-breakpoint
CREATE TRIGGER environment_snapshot_variant_delete AFTER DELETE ON variants
BEGIN
  INSERT INTO environment_snapshot_remeasure SELECT environment_id, flag_id FROM flag_configs WHERE flag_id = OLD.flag_id;
END;
--> statement-breakpoint
CREATE TRIGGER environment_snapshot_targeting_insert AFTER INSERT ON targeting_rules
BEGIN
  INSERT INTO environment_snapshot_remeasure VALUES (NEW.environment_id, NEW.flag_id);
END;
--> statement-breakpoint
CREATE TRIGGER environment_snapshot_targeting_update
AFTER UPDATE OF priority, conditions, segment_id, variant_id, percentage_rollout ON targeting_rules
BEGIN
  INSERT INTO environment_snapshot_remeasure VALUES (NEW.environment_id, NEW.flag_id);
END;
--> statement-breakpoint
CREATE TRIGGER environment_snapshot_targeting_delete AFTER DELETE ON targeting_rules
BEGIN
  INSERT INTO environment_snapshot_remeasure VALUES (OLD.environment_id, OLD.flag_id);
END;
--> statement-breakpoint
CREATE TRIGGER environment_snapshot_segment_update AFTER UPDATE OF conditions ON segments
WHEN OLD.conditions IS NOT NEW.conditions
BEGIN
  INSERT INTO environment_snapshot_remeasure
  SELECT DISTINCT environment_id, flag_id FROM targeting_rules WHERE app_id = NEW.app_id AND segment_id = NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER environment_snapshot_experiment_insert AFTER INSERT ON experiments
WHEN NEW.status = 'running'
BEGIN
  INSERT INTO environment_snapshot_remeasure VALUES (NEW.environment_id, NEW.flag_id);
END;
--> statement-breakpoint
CREATE TRIGGER environment_snapshot_experiment_update
AFTER UPDATE OF status, live_run_id, targeting_key_field, targeting_key_type ON experiments
WHEN (OLD.status = 'running' OR NEW.status = 'running')
  AND (NEW.status IS NOT OLD.status OR NEW.live_run_id IS NOT OLD.live_run_id
    OR NEW.targeting_key_field IS NOT OLD.targeting_key_field OR NEW.targeting_key_type IS NOT OLD.targeting_key_type)
BEGIN
  -- Start, including an Approval-applied Start, changes the live Run pointer in
  -- its existing atomic D1 batch. At this boundary the new frozen Run exists.
  INSERT INTO environment_snapshot_remeasure VALUES (NEW.environment_id, NEW.flag_id);
END;
--> statement-breakpoint
CREATE TRIGGER environment_snapshot_experiment_delete AFTER DELETE ON experiments
WHEN OLD.status = 'running'
BEGIN
  INSERT INTO environment_snapshot_remeasure VALUES (OLD.environment_id, OLD.flag_id);
END;
--> statement-breakpoint
CREATE TRIGGER environment_snapshot_referenced_run_insert AFTER INSERT ON runs
BEGIN
  INSERT INTO environment_snapshot_remeasure
  SELECT environment_id, flag_id FROM experiments
  WHERE id = NEW.experiment_id AND app_id = NEW.app_id
    AND environment_id = NEW.environment_id AND status = 'running' AND live_run_id = NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER environment_snapshot_referenced_run_delete AFTER DELETE ON runs
BEGIN
  INSERT INTO environment_snapshot_remeasure
  SELECT environment_id, flag_id FROM experiments
  WHERE id = OLD.experiment_id AND app_id = OLD.app_id
    AND environment_id = OLD.environment_id AND status = 'running' AND live_run_id = OLD.id;
END;
