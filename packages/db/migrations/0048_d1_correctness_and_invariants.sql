-- SPL-854: D1 delivery trigger ISO 8601 UTC timestamps, flag-change attribution
-- and single-write temporary_environment classification, runs.ended_by, and
-- NULL-safe / single-running partial unique invariants.

DROP TRIGGER IF EXISTS `convex_environment_version_delivery_after_update`;
--> statement-breakpoint
CREATE TRIGGER `convex_environment_version_delivery_after_update`
AFTER UPDATE OF `config_version` ON `environments`
WHEN NEW.`config_version` > OLD.`config_version`
BEGIN
  INSERT OR IGNORE INTO `config_webhook_deliveries` (
    `delivery_id`, `installation_id`, `app_id`, `environment_id`, `environment_version`,
    `body_json`, `state`, `attempt_count`, `next_attempt_at`, `created_at`
  )
  SELECT
    substr(replace(installation.`installation_id`, '-', ''), 1, 8) || '-' ||
    substr(replace(installation.`installation_id`, '-', ''), 9, 4) || '-' ||
    substr(replace(installation.`installation_id`, '-', ''), 13, 4) || '-' ||
    substr(replace(installation.`installation_id`, '-', ''), 17, 4) || '-' ||
    substr(replace(installation.`installation_id`, '-', ''), 21, 4) || printf('%08x', NEW.`config_version`),
    installation.`installation_id`, NEW.`app_id`, NEW.`id`, NEW.`config_version`,
    json_object(
      'deliveryId',
        substr(replace(installation.`installation_id`, '-', ''), 1, 8) || '-' ||
        substr(replace(installation.`installation_id`, '-', ''), 9, 4) || '-' ||
        substr(replace(installation.`installation_id`, '-', ''), 13, 4) || '-' ||
        substr(replace(installation.`installation_id`, '-', ''), 17, 4) || '-' ||
        substr(replace(installation.`installation_id`, '-', ''), 21, 4) || printf('%08x', NEW.`config_version`),
      'type', 'config.changed', 'appId', NEW.`app_id`,
      'environmentId', NEW.`id`, 'environmentVersion', NEW.`config_version`,
      'changed', json_object('entity', 'environment', 'id', NEW.`id`)
    ),
    'pending', 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM `convex_installations` installation
  WHERE installation.`app_id` = NEW.`app_id` AND installation.`environment_id` = NEW.`id` AND installation.`status` = 'active'
    AND installation.`deployment_missing_at` IS NULL;
END;
--> statement-breakpoint

DROP TRIGGER IF EXISTS `cloudflare_environment_version_delivery_after_update`;
--> statement-breakpoint
CREATE TRIGGER `cloudflare_environment_version_delivery_after_update`
AFTER UPDATE OF `config_version` ON `environments`
WHEN NEW.`config_version` > OLD.`config_version`
BEGIN
  UPDATE `cloudflare_config_deliveries`
  SET `state` = 'suppressed'
  WHERE `app_id` = NEW.`app_id`
    AND `environment_id` = NEW.`id`
    AND `state` = 'pending';

  INSERT OR IGNORE INTO `cloudflare_config_deliveries` (
    `delivery_id`, `installation_id`, `app_id`, `environment_id`, `environment_version`,
    `state`, `attempt_count`, `next_attempt_at`, `created_at`
  )
  SELECT
    substr(replace(installation.`installation_id`, '-', ''), 1, 8) || '-' ||
    substr(replace(installation.`installation_id`, '-', ''), 9, 4) || '-' ||
    substr(replace(installation.`installation_id`, '-', ''), 13, 4) || '-' ||
    substr(replace(installation.`installation_id`, '-', ''), 17, 4) || '-' ||
    substr(replace(installation.`installation_id`, '-', ''), 21, 4) || printf('%08x', NEW.`config_version`),
    installation.`installation_id`, NEW.`app_id`, NEW.`id`, NEW.`config_version`,
    'pending', 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  FROM `cloudflare_installations` installation
  WHERE installation.`app_id` = NEW.`app_id`
    AND installation.`environment_id` = NEW.`id`
    AND installation.`status` = 'active';
END;
--> statement-breakpoint

-- Normalize pre-existing SQLite space-separated timestamps ("YYYY-MM-DD HH:MM:SS")
-- written by the previous delivery triggers into canonical ISO 8601 UTC.
UPDATE `config_webhook_deliveries`
SET `created_at` = replace(`created_at`, ' ', 'T') || '.000Z'
WHERE length(`created_at`) = 19
  AND `created_at` GLOB '????-??-?? ??:??:??'
  AND strftime('%Y-%m-%d %H:%M:%S', `created_at`) = `created_at`;
--> statement-breakpoint
UPDATE `config_webhook_deliveries`
SET `next_attempt_at` = replace(`next_attempt_at`, ' ', 'T') || '.000Z'
WHERE length(`next_attempt_at`) = 19
  AND `next_attempt_at` GLOB '????-??-?? ??:??:??'
  AND strftime('%Y-%m-%d %H:%M:%S', `next_attempt_at`) = `next_attempt_at`;
--> statement-breakpoint
UPDATE `cloudflare_config_deliveries`
SET `created_at` = replace(`created_at`, ' ', 'T') || '.000Z'
WHERE length(`created_at`) = 19
  AND `created_at` GLOB '????-??-?? ??:??:??'
  AND strftime('%Y-%m-%d %H:%M:%S', `created_at`) = `created_at`;
--> statement-breakpoint
UPDATE `cloudflare_config_deliveries`
SET `next_attempt_at` = replace(`next_attempt_at`, ' ', 'T') || '.000Z'
WHERE length(`next_attempt_at`) = 19
  AND `next_attempt_at` GLOB '????-??-?? ??:??:??'
  AND strftime('%Y-%m-%d %H:%M:%S', `next_attempt_at`) = `next_attempt_at`;
--> statement-breakpoint

-- Record who ended a Run so flag_change_run_after_update attributes the ending
-- actor instead of misattributing the Run creator.
ALTER TABLE `runs` ADD `ended_by` text;
--> statement-breakpoint

-- Drop the secondary AFTER INSERT UPDATE trigger; per-Environment triggers below
-- inline the temporary_environment lookup in a single INSERT.
DROP TRIGGER IF EXISTS `flag_change_events_environment_kind`;
--> statement-breakpoint

DROP TRIGGER IF EXISTS `flag_change_flag_after_update`;
--> statement-breakpoint
CREATE TRIGGER `flag_change_flag_after_update`
AFTER UPDATE ON `flags`
BEGIN
  INSERT INTO `flag_change_events` (
    `app_id`, `environment_id`, `flag_id`, `flag_key`, `action`, `target_type`,
    `actor_ref`, `actor_via`, `changed_at`, `diff_json`, `temporary_environment`
  ) VALUES (
    NEW.`app_id`, NULL, NEW.`id`, NEW.`key`, 'updated', 'flag',
    NEW.`updated_by`, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    json_object(
      'key', json_array(OLD.`key`, NEW.`key`),
      'name', json_array(OLD.`name`, NEW.`name`),
      'defaultVariantId', json_array(OLD.`default_variant_id`, NEW.`default_variant_id`),
      'lifecycleClass', json_array(OLD.`lifecycle_class`, NEW.`lifecycle_class`),
      'owner', json_array(OLD.`owner`, NEW.`owner`),
      'expiresAt', json_array(OLD.`expires_at`, NEW.`expires_at`),
      'schema', json_array(OLD.`schema`, NEW.`schema`)
    ),
    0
  );
END;
--> statement-breakpoint

DROP TRIGGER IF EXISTS `flag_change_flag_after_delete`;
--> statement-breakpoint
CREATE TRIGGER `flag_change_flag_after_delete`
AFTER DELETE ON `flags`
BEGIN
  INSERT INTO `flag_change_events` (
    `app_id`, `environment_id`, `flag_id`, `flag_key`, `action`, `target_type`,
    `actor_ref`, `actor_via`, `changed_at`, `diff_json`, `temporary_environment`
  ) VALUES (
    OLD.`app_id`, NULL, OLD.`id`, OLD.`key`, 'deleted', 'flag',
    NULL, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NULL, 0
  );
END;
--> statement-breakpoint

DROP TRIGGER IF EXISTS `flag_change_config_after_update`;
--> statement-breakpoint
CREATE TRIGGER `flag_change_config_after_update`
AFTER UPDATE ON `flag_configs`
BEGIN
  INSERT INTO `flag_change_events` (
    `app_id`, `environment_id`, `flag_id`, `flag_key`, `action`, `target_type`,
    `actor_ref`, `actor_via`, `changed_at`, `diff_json`, `temporary_environment`
  ) SELECT
    NEW.`app_id`, NEW.`environment_id`, NEW.`flag_id`, flag.`key`, 'updated', 'flag_config',
    NEW.`updated_by`, NEW.`updated_via`, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    json_object(
      'enabled', json_array(OLD.`enabled`, NEW.`enabled`),
      'rollout', json_array(OLD.`rollout`, NEW.`rollout`),
      'defaultVariantId', json_array(OLD.`default_variant_id`, NEW.`default_variant_id`),
      'availableVariantNames', json_array(OLD.`available_variant_names`, NEW.`available_variant_names`)
    ),
    EXISTS (
      SELECT 1 FROM `environments` env
      WHERE env.`id` = NEW.`environment_id` AND env.`app_id` = NEW.`app_id` AND env.`expires_at` IS NOT NULL
    )
  FROM `flags` flag WHERE flag.`id` = NEW.`flag_id`;
END;
--> statement-breakpoint

DROP TRIGGER IF EXISTS `flag_change_config_after_delete`;
--> statement-breakpoint
CREATE TRIGGER `flag_change_config_after_delete`
AFTER DELETE ON `flag_configs`
BEGIN
  INSERT INTO `flag_change_events` (
    `app_id`, `environment_id`, `flag_id`, `flag_key`, `action`, `target_type`,
    `actor_ref`, `actor_via`, `changed_at`, `diff_json`, `temporary_environment`
  ) SELECT
    OLD.`app_id`, OLD.`environment_id`, OLD.`flag_id`, flag.`key`, 'deleted', 'flag_config',
    NULL, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NULL,
    EXISTS (
      SELECT 1 FROM `environments` env
      WHERE env.`id` = OLD.`environment_id` AND env.`app_id` = OLD.`app_id` AND env.`expires_at` IS NOT NULL
    )
  FROM `flags` flag WHERE flag.`id` = OLD.`flag_id`;
END;
--> statement-breakpoint

DROP TRIGGER IF EXISTS `flag_change_rule_after_insert`;
--> statement-breakpoint
CREATE TRIGGER `flag_change_rule_after_insert`
AFTER INSERT ON `targeting_rules`
BEGIN
  INSERT INTO `flag_change_events` (
    `app_id`, `environment_id`, `flag_id`, `flag_key`, `action`, `target_type`,
    `actor_ref`, `actor_via`, `changed_at`, `diff_json`, `temporary_environment`
  ) SELECT
    NEW.`app_id`, NEW.`environment_id`, NEW.`flag_id`, flag.`key`, 'updated', 'targeting_rule',
    NULL, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    json_object('ruleId', NEW.`id`, 'priority', NEW.`priority`, 'change', 'added'),
    EXISTS (
      SELECT 1 FROM `environments` env
      WHERE env.`id` = NEW.`environment_id` AND env.`app_id` = NEW.`app_id` AND env.`expires_at` IS NOT NULL
    )
  FROM `flags` flag WHERE flag.`id` = NEW.`flag_id`;
END;
--> statement-breakpoint

DROP TRIGGER IF EXISTS `flag_change_rule_after_update`;
--> statement-breakpoint
CREATE TRIGGER `flag_change_rule_after_update`
AFTER UPDATE ON `targeting_rules`
BEGIN
  INSERT INTO `flag_change_events` (
    `app_id`, `environment_id`, `flag_id`, `flag_key`, `action`, `target_type`,
    `actor_ref`, `actor_via`, `changed_at`, `diff_json`, `temporary_environment`
  ) SELECT
    NEW.`app_id`, NEW.`environment_id`, NEW.`flag_id`, flag.`key`, 'updated', 'targeting_rule',
    NULL, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    json_object(
      'ruleId', NEW.`id`,
      'priority', json_array(OLD.`priority`, NEW.`priority`),
      'conditions', json_array(OLD.`conditions`, NEW.`conditions`),
      'segmentId', json_array(OLD.`segment_id`, NEW.`segment_id`),
      'variantId', json_array(OLD.`variant_id`, NEW.`variant_id`),
      'percentageRollout', json_array(OLD.`percentage_rollout`, NEW.`percentage_rollout`)
    ),
    EXISTS (
      SELECT 1 FROM `environments` env
      WHERE env.`id` = NEW.`environment_id` AND env.`app_id` = NEW.`app_id` AND env.`expires_at` IS NOT NULL
    )
  FROM `flags` flag WHERE flag.`id` = NEW.`flag_id`;
END;
--> statement-breakpoint

DROP TRIGGER IF EXISTS `flag_change_rule_after_delete`;
--> statement-breakpoint
CREATE TRIGGER `flag_change_rule_after_delete`
AFTER DELETE ON `targeting_rules`
BEGIN
  INSERT INTO `flag_change_events` (
    `app_id`, `environment_id`, `flag_id`, `flag_key`, `action`, `target_type`,
    `actor_ref`, `actor_via`, `changed_at`, `diff_json`, `temporary_environment`
  ) SELECT
    OLD.`app_id`, OLD.`environment_id`, OLD.`flag_id`, flag.`key`, 'updated', 'targeting_rule',
    NULL, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    json_object('ruleId', OLD.`id`, 'change', 'removed'),
    EXISTS (
      SELECT 1 FROM `environments` env
      WHERE env.`id` = OLD.`environment_id` AND env.`app_id` = OLD.`app_id` AND env.`expires_at` IS NOT NULL
    )
  FROM `flags` flag WHERE flag.`id` = OLD.`flag_id`;
END;
--> statement-breakpoint

DROP TRIGGER IF EXISTS `flag_change_run_after_insert`;
--> statement-breakpoint
CREATE TRIGGER `flag_change_run_after_insert`
AFTER INSERT ON `runs`
BEGIN
  INSERT INTO `flag_change_events` (
    `app_id`, `environment_id`, `flag_id`, `flag_key`, `action`, `target_type`,
    `actor_ref`, `actor_via`, `changed_at`, `diff_json`, `temporary_environment`
  ) SELECT
    NEW.`app_id`, NEW.`environment_id`, experiment.`flag_id`, flag.`key`, 'updated', 'run',
    NEW.`created_by`, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    json_object('runId', NEW.`id`, 'runNumber', NEW.`run_number`, 'status', NEW.`status`, 'allocation', NEW.`allocation`),
    EXISTS (
      SELECT 1 FROM `environments` env
      WHERE env.`id` = NEW.`environment_id` AND env.`app_id` = NEW.`app_id` AND env.`expires_at` IS NOT NULL
    )
  FROM `experiments` experiment JOIN `flags` flag ON flag.`id` = experiment.`flag_id`
  WHERE experiment.`id` = NEW.`experiment_id`;
END;
--> statement-breakpoint

DROP TRIGGER IF EXISTS `flag_change_run_after_update`;
--> statement-breakpoint
CREATE TRIGGER `flag_change_run_after_update`
AFTER UPDATE OF `status` ON `runs`
WHEN NEW.`status` <> OLD.`status`
BEGIN
  INSERT INTO `flag_change_events` (
    `app_id`, `environment_id`, `flag_id`, `flag_key`, `action`, `target_type`,
    `actor_ref`, `actor_via`, `changed_at`, `diff_json`, `temporary_environment`
  ) SELECT
    NEW.`app_id`, NEW.`environment_id`, experiment.`flag_id`, flag.`key`, 'updated', 'run',
    NEW.`ended_by`, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
    json_object('runId', NEW.`id`, 'status', json_array(OLD.`status`, NEW.`status`), 'endReason', NEW.`end_reason`),
    EXISTS (
      SELECT 1 FROM `environments` env
      WHERE env.`id` = NEW.`environment_id` AND env.`app_id` = NEW.`app_id` AND env.`expires_at` IS NOT NULL
    )
  FROM `experiments` experiment JOIN `flags` flag ON flag.`id` = experiment.`flag_id`
  WHERE experiment.`id` = NEW.`experiment_id`;
END;
--> statement-breakpoint

-- SQLite NULL-safe uniqueness invariants (NULLs are distinct in standard UNIQUE indexes).
CREATE UNIQUE INDEX `trusted_idps_global_issuer_unique`
  ON `trusted_idps` (`issuer`)
  WHERE `org_id` IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX `privacy_requests_org_idempotency_unique`
  ON `privacy_requests` (`org_id`, `requested_by`, `request_type`, `idempotency_key`)
  WHERE `app_id` IS NULL AND `idempotency_key` IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX `apps_create_idempotency_system_unique`
  ON `apps` (`organization_id`, `create_idempotency_key`)
  WHERE `created_by` IS NULL AND `create_idempotency_key` IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX `flags_create_idempotency_system_unique`
  ON `flags` (`app_id`, `create_idempotency_key`)
  WHERE `created_by` IS NULL AND `create_idempotency_key` IS NOT NULL;
--> statement-breakpoint

-- Single-running invariants at the storage boundary.
CREATE UNIQUE INDEX `experiments_one_running_per_flag_unique`
  ON `experiments` (`app_id`, `environment_id`, `flag_id`)
  WHERE `status` = 'running';
--> statement-breakpoint
CREATE UNIQUE INDEX `runs_one_running_per_experiment_unique`
  ON `runs` (`experiment_id`)
  WHERE `status` = 'running';
