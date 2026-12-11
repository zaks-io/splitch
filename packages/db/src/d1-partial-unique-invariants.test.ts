import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLocalD1, type LocalD1 } from "./repo/test-d1-pool";
import { FLAG_CHANGE_NOW as NOW } from "./repo/test-flag-change-fixtures";
import { type SeededTenants, seedTwoTenants } from "./repo/test-seed";

let local: LocalD1;
let seed: SeededTenants;

beforeEach(async () => {
  local = await createLocalD1();
  seed = await seedTwoTenants(local.d1);
});

afterEach(async () => {
  await local.dispose();
});

describe("0048 NULL-safe and single-running partial unique invariants", () => {
  it("rejects duplicate global trusted_idps and org-scoped idempotent privacy_requests", async () => {
    await local.d1
      .prepare(
        `INSERT INTO trusted_idps (idp_id, org_id, issuer, jwks_uri, client_ids, enabled, created_at)
         VALUES ('idp_g1', NULL, 'https://idp.example', 'https://idp.example/jwks', '[]', 1, ?)`,
      )
      .bind(NOW)
      .run();
    await expect(
      local.d1
        .prepare(
          `INSERT INTO trusted_idps (idp_id, org_id, issuer, jwks_uri, client_ids, enabled, created_at)
           VALUES ('idp_g2', NULL, 'https://idp.example', 'https://idp.example/jwks', '[]', 1, ?)`,
        )
        .bind(NOW)
        .run(),
    ).rejects.toThrow(/UNIQUE constraint failed/i);

    // Tenant-scoped IdP with the same issuer remains allowed.
    await local.d1
      .prepare(
        `INSERT INTO trusted_idps (idp_id, org_id, issuer, jwks_uri, client_ids, enabled, created_at)
         VALUES ('idp_t1', ?, 'https://idp.example', 'https://idp.example/jwks', '[]', 1, ?)`,
      )
      .bind(seed.a.orgId, NOW)
      .run();

    await local.d1
      .prepare(
        `INSERT INTO privacy_requests (
          request_id, org_id, app_id, request_type, subject_type, subject_ref, requested_by,
          status, received_at, ack_due_at, response_due_at, idempotency_key
        ) VALUES ('pr_1', ?, NULL, 'erasure', 'user', 'sub', 'user_a', 'received', ?, ?, ?, 'idem_org')`,
      )
      .bind(seed.a.orgId, NOW, NOW, NOW)
      .run();
    await expect(
      local.d1
        .prepare(
          `INSERT INTO privacy_requests (
            request_id, org_id, app_id, request_type, subject_type, subject_ref, requested_by,
            status, received_at, ack_due_at, response_due_at, idempotency_key
          ) VALUES ('pr_2', ?, NULL, 'erasure', 'user', 'sub', 'user_a', 'received', ?, ?, ?, 'idem_org')`,
        )
        .bind(seed.a.orgId, NOW, NOW, NOW)
        .run(),
    ).rejects.toThrow(/UNIQUE constraint failed/i);

    // Non-idempotent org-level requests (idempotency_key IS NULL) remain allowed.
    for (const id of ["pr_null_1", "pr_null_2"]) {
      await local.d1
        .prepare(
          `INSERT INTO privacy_requests (
            request_id, org_id, app_id, request_type, subject_type, subject_ref, requested_by,
            status, received_at, ack_due_at, response_due_at, idempotency_key
          ) VALUES (?, ?, NULL, 'erasure', 'user', 'sub', 'user_a', 'received', ?, ?, ?, NULL)`,
        )
        .bind(id, seed.a.orgId, NOW, NOW, NOW)
        .run();
    }
  });

  it("rejects duplicate system idempotency keys on apps/flags and concurrent running Experiments/Runs", async () => {
    await local.d1
      .prepare(
        `INSERT INTO apps (id, organization_id, name, key, create_idempotency_key, created_at, updated_at, created_by)
         VALUES ('app_sys_1', ?, 'Sys 1', 'sys-1', 'sys_idem', ?, ?, NULL)`,
      )
      .bind(seed.a.orgId, NOW, NOW)
      .run();
    await expect(
      local.d1
        .prepare(
          `INSERT INTO apps (id, organization_id, name, key, create_idempotency_key, created_at, updated_at, created_by)
           VALUES ('app_sys_2', ?, 'Sys 2', 'sys-2', 'sys_idem', ?, ?, NULL)`,
        )
        .bind(seed.a.orgId, NOW, NOW)
        .run(),
    ).rejects.toThrow(/UNIQUE constraint failed/i);

    await local.d1
      .prepare(
        `INSERT INTO flags (id, app_id, key, name, create_idempotency_key, created_at, updated_at, created_by)
         VALUES ('flag_sys_1', ?, 'flag-sys-1', 'Sys 1', 'flag_idem', ?, ?, NULL)`,
      )
      .bind(seed.a.appId, NOW, NOW)
      .run();
    await expect(
      local.d1
        .prepare(
          `INSERT INTO flags (id, app_id, key, name, create_idempotency_key, created_at, updated_at, created_by)
           VALUES ('flag_sys_2', ?, 'flag-sys-2', 'Sys 2', 'flag_idem', ?, ?, NULL)`,
        )
        .bind(seed.a.appId, NOW, NOW)
        .run(),
    ).rejects.toThrow(/UNIQUE constraint failed/i);

    await local.d1
      .prepare("UPDATE experiments SET status = 'running' WHERE id = ?")
      .bind(seed.a.experimentId)
      .run();
    await expect(
      local.d1
        .prepare(
          `INSERT INTO experiments (
            id, app_id, environment_id, key, flag_id, name, status, targeting_key_field,
            targeting_key_type, metrics, guardrail_metrics, dimensions, created_at, updated_at
          ) VALUES ('exp_dup_run', ?, ?, 'dup-run', ?, 'Dup', 'running', 'userId', 'user', '[]', '[]', '[]', ?, ?)`,
        )
        .bind(seed.a.appId, seed.a.environmentId, seed.a.flagId, NOW, NOW)
        .run(),
    ).rejects.toThrow(/UNIQUE constraint failed/i);

    // Additional draft Experiments on the same Flag remain allowed.
    await local.d1
      .prepare(
        `INSERT INTO experiments (
          id, app_id, environment_id, key, flag_id, name, status, targeting_key_field,
          targeting_key_type, metrics, guardrail_metrics, dimensions, created_at, updated_at
        ) VALUES ('exp_draft_ok', ?, ?, 'draft-ok', ?, 'Draft', 'draft', 'userId', 'user', '[]', '[]', '[]', ?, ?)`,
      )
      .bind(seed.a.appId, seed.a.environmentId, seed.a.flagId, NOW, NOW)
      .run();

    await expect(
      local.d1
        .prepare(
          `INSERT INTO runs (
            id, app_id, environment_id, experiment_id, run_number, status, targeting_key_field,
            targeting_key_type, salt, allocation, variant_set, control_variant_id, targeting_rules,
            confidence_level, decision_family, guardrail_decisions, config_hash, started_at, created_at
          ) VALUES (
            'run_dup_running', ?, ?, ?, 99, 'running', 'userId', 'user', 'salt_99', '{}', '[]', ?, '[]',
            0.95, '[]', '[]', 'hash_99', ?, ?
          )`,
        )
        .bind(seed.a.appId, seed.a.environmentId, seed.a.experimentId, seed.a.variantId, NOW, NOW)
        .run(),
    ).rejects.toThrow(/UNIQUE constraint failed/i);

    // Multiple ended Runs on the same Experiment remain allowed.
    await local.d1
      .prepare(
        `INSERT INTO runs (
          id, app_id, environment_id, experiment_id, run_number, status, targeting_key_field,
          targeting_key_type, salt, allocation, variant_set, control_variant_id, targeting_rules,
          confidence_level, decision_family, guardrail_decisions, config_hash, started_at, ended_at, created_at
        ) VALUES (
          'run_ended_ok', ?, ?, ?, 98, 'ended', 'userId', 'user', 'salt_98', '{}', '[]', ?, '[]',
          0.95, '[]', '[]', 'hash_98', ?, ?, ?
        )`,
      )
      .bind(
        seed.a.appId,
        seed.a.environmentId,
        seed.a.experimentId,
        seed.a.variantId,
        NOW,
        NOW,
        NOW,
      )
      .run();
  });
});
