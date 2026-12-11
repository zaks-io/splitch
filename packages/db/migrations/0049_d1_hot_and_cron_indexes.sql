-- SPL-856: Add missing D1 hot-path, cron-probe, and cascade indexes, and tighten
-- active-delivery and pending-work indexes to partial predicates.
--
-- Pre-deploy operator check on production D1 before applying:
--   SELECT key_hash, COUNT(*) FROM api_keys GROUP BY key_hash HAVING COUNT(*) > 1;
-- must return zero rows before api_keys_key_hash_unique is created.

-- 1. Hot-path auth, snapshot, and scoped read indexes.
CREATE INDEX app_memberships_user_id_idx
  ON app_memberships(user_id);

CREATE INDEX flag_configs_app_env_idx
  ON flag_configs(app_id, environment_id);

CREATE INDEX experiments_app_env_status_idx
  ON experiments(app_id, environment_id, status);

CREATE INDEX runs_app_env_status_idx
  ON runs(app_id, environment_id, status);

CREATE INDEX experiment_conclusions_app_exp_idx
  ON experiment_conclusions(app_id, experiment_id);

CREATE INDEX api_keys_app_env_idx
  ON api_keys(app_id, environment_id);

DROP INDEX IF EXISTS api_keys_key_hash_idx;
CREATE UNIQUE INDEX api_keys_key_hash_unique
  ON api_keys(key_hash);

CREATE INDEX client_keys_app_env_idx
  ON client_keys(app_id, environment_id);

-- 2. Cron-probe, retention, and cascade indexes.
CREATE INDEX privacy_jobs_reconcile_status_idx
  ON privacy_jobs(status, updated_at)
  WHERE status IN ('queued', 'failed');

CREATE INDEX privacy_jobs_running_lease_idx
  ON privacy_jobs(lease_expires_at)
  WHERE status = 'running';

CREATE INDEX privacy_jobs_artifact_expiry_idx
  ON privacy_jobs(artifact_expires_at, job_id)
  WHERE artifact_key IS NOT NULL;

CREATE INDEX privacy_requests_org_app_idx
  ON privacy_requests(org_id, app_id);

CREATE INDEX pat_rotations_step_up_jti_idx
  ON personal_access_token_rotations(step_up_jti)
  WHERE step_up_jti IS NOT NULL;

CREATE INDEX personal_access_token_rotations_active_updated_idx
  ON personal_access_token_rotations(updated_at)
  WHERE phase NOT IN ('completed', 'retired');

CREATE INDEX targeting_rules_app_segment_idx
  ON targeting_rules(app_id, segment_id)
  WHERE segment_id IS NOT NULL;

CREATE INDEX claim_verifications_expires_at_idx
  ON claim_verifications(expires_at);

CREATE INDEX claim_idempotency_verification_id_idx
  ON claim_idempotency(verification_id);

CREATE INDEX organizations_provisional_expiry_idx
  ON organizations(demo_expires_at)
  WHERE is_provisional = 1 AND demo_expires_at IS NOT NULL;

CREATE INDEX event_definition_versions_app_idx
  ON event_definition_versions(app_id);

CREATE INDEX run_srm_alarms_app_idx
  ON run_srm_alarms(app_id);

CREATE INDEX conclusion_approval_requests_app_idx
  ON conclusion_approval_requests(app_id);

-- 3. Tighten existing full indexes to partial active-row predicates.
DROP INDEX IF EXISTS environments_expires_at_idx;
CREATE INDEX environments_expires_at_idx
  ON environments(expires_at)
  WHERE expires_at IS NOT NULL;

DROP INDEX IF EXISTS control_plane_audit_events_pending_idx;
CREATE INDEX control_plane_audit_events_pending_idx
  ON control_plane_audit_events(seq)
  WHERE forwarded_at IS NULL;

-- Non-partial scoped indexes keep all-state delivery queries (listPushInstallations,
-- deleteAppCascade, provisional org reap) and old/new Worker nextDeliveryWakeAt
-- (state IN ('pending', 'leased')) bounded to one App/Environment while every
-- dispatch/lease index stays strictly partial.
CREATE INDEX config_webhook_delivery_scope_idx
  ON config_webhook_deliveries(app_id, environment_id, state);

CREATE INDEX cloudflare_config_delivery_scope_idx
  ON cloudflare_config_deliveries(app_id, environment_id, state);

-- Active-delivery indexes exclude terminal/delivered/suppressed history.
-- *_lease_idx keeps WHERE state IN ('pending', 'leased') so already-deployed
-- Workers running INDEXED BY *_lease_idx with state IN ('pending', 'leased')
-- remain compatible during the D1-before-Workers deploy window; Cloudflare
-- unscoped due-pending dispatch uses cloudflare_config_delivery_pending_idx.
DROP INDEX IF EXISTS config_webhook_delivery_lease_idx;
CREATE INDEX config_webhook_delivery_lease_idx
  ON config_webhook_deliveries(state, next_attempt_at, lease_expires_at)
  WHERE state IN ('pending', 'leased');

DROP INDEX IF EXISTS config_webhook_delivery_expiry_idx;
CREATE INDEX config_webhook_delivery_expiry_idx
  ON config_webhook_deliveries(state, lease_expires_at)
  WHERE state = 'leased';

DROP INDEX IF EXISTS config_webhook_delivery_installation_lease_idx;
CREATE INDEX config_webhook_delivery_installation_lease_idx
  ON config_webhook_deliveries(installation_id, state, lease_expires_at)
  WHERE state = 'leased';

DROP INDEX IF EXISTS cloudflare_config_delivery_lease_idx;
CREATE INDEX cloudflare_config_delivery_lease_idx
  ON cloudflare_config_deliveries(state, next_attempt_at, lease_expires_at)
  WHERE state IN ('pending', 'leased');

CREATE INDEX cloudflare_config_delivery_pending_idx
  ON cloudflare_config_deliveries(next_attempt_at)
  WHERE state = 'pending';

DROP INDEX IF EXISTS cloudflare_config_delivery_expiry_idx;
CREATE INDEX cloudflare_config_delivery_expiry_idx
  ON cloudflare_config_deliveries(state, lease_expires_at)
  WHERE state = 'leased';

DROP INDEX IF EXISTS cloudflare_config_delivery_env_due_idx;
CREATE INDEX cloudflare_config_delivery_env_due_idx
  ON cloudflare_config_deliveries(app_id, environment_id, state, next_attempt_at, lease_expires_at)
  WHERE state = 'pending';

DROP INDEX IF EXISTS cloudflare_config_delivery_env_expiry_idx;
CREATE INDEX cloudflare_config_delivery_env_expiry_idx
  ON cloudflare_config_deliveries(app_id, environment_id, state, lease_expires_at)
  WHERE state = 'leased';

DROP INDEX IF EXISTS cloudflare_config_delivery_app_due_idx;
CREATE INDEX cloudflare_config_delivery_app_due_idx
  ON cloudflare_config_deliveries(app_id, state, next_attempt_at, lease_expires_at)
  WHERE state = 'pending';
