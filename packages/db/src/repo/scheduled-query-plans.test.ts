import { afterEach, beforeEach, expect, it } from "vitest";
import { appScope, createRepository, envScope } from "../index";
import { insertDeliveries, LATER, NOW, observeD1 } from "./delivery-claim-fixture";
import { createLocalD1, type LocalD1 } from "./test-d1-pool";
import { type SeededTenants, seedTwoTenants } from "./test-seed";

let local: LocalD1;
let seed: SeededTenants;

const PAST = "2026-08-24T00:00:00.000Z";
const TABLE_SCAN_LINE = /^SCAN (?!SUBQUERY\b|\(subquery-\d+\))\S+(?: AS \S+)?$/;

beforeEach(async () => {
  local = await createLocalD1();
  seed = await seedTwoTenants(local.d1);
});
afterEach(async () => local.dispose());

async function explain(query: { sql: string; values: unknown[] }): Promise<string> {
  const result = await local.d1
    .prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
    .bind(...query.values)
    .all<{ detail: string }>();
  return result.results.map((row) => row.detail).join("\n");
}

function assertNoFullTableScan(plan: string, label: string) {
  for (const line of plan.split("\n")) {
    expect(line.trim(), `${label} fell back to a full table scan:\n${plan}`).not.toMatch(
      TABLE_SCAN_LINE,
    );
  }
}

async function seedScheduledProbeTables() {
  await insertDeliveries(local.d1, seed, "convex", 2);
  await insertDeliveries(local.d1, seed, "cloudflare", 2);
  await local.d1.batch([
    local.d1
      .prepare(
        "INSERT INTO privacy_requests (request_id, org_id, app_id, request_type, subject_type, subject_ref, requested_by, status, received_at, ack_due_at, response_due_at) VALUES ('req_1', ?, ?, 'export', 'entity', '[\"hash_1\"]', 'user_a', 'processing', ?, ?, ?)",
      )
      .bind(seed.a.orgId, seed.a.appId, PAST, NOW, LATER),
    local.d1
      .prepare(
        "INSERT INTO privacy_jobs (job_id, request_id, kind, status, store_status_json, identity_version, artifact_key, artifact_expires_at, created_at, updated_at) VALUES ('job_1', 'req_1', 'export', 'queued', '{}', 'v1', 'art_1', ?, ?, ?)",
      )
      .bind(PAST, PAST, PAST),
    local.d1
      .prepare(
        "INSERT INTO personal_access_token_step_up_uses (jti, user_id, consumed_at, expires_at) VALUES ('jti_1', 'user_a', ?, ?)",
      )
      .bind(PAST, PAST),
    local.d1
      .prepare(
        "INSERT INTO personal_access_tokens (id, user_id, name, token_hash, grants, created_at) VALUES ('pat_1', 'user_a', 'ci', 'hash_pat_1', '[]', ?)",
      )
      .bind(PAST),
    local.d1
      .prepare(
        "INSERT INTO personal_access_token_rotations (id, user_id, token_id, previous_hash, candidate_hash, operation_hash, step_up_jti, phase, claimed_at, updated_at) VALUES ('rot_1', 'user_a', 'pat_1', 'old', 'cand', 'op', 'jti_1', 'claimed', ?, ?)",
      )
      .bind(PAST, PAST),
    local.d1
      .prepare(
        "INSERT INTO control_plane_audit_events (event_id, app_id, organization_id, action, resource_type, resource_id, outcome, changes_json, changed_at, forwarded_at) VALUES ('evt_1', ?, ?, 'flag.update', 'flag', ?, 'ok', '{}', ?, NULL)",
      )
      .bind(seed.a.appId, seed.a.orgId, seed.a.flagId, PAST),
  ]);
}

function scopedIndexChecks() {
  const { appId, environmentId } = envScope(seed.a.appId, seed.a.environmentId);
  return [
    [
      "flag_configs_app_env_idx",
      "SELECT id FROM flag_configs WHERE app_id = ? AND environment_id = ?",
      [appId, environmentId],
    ],
    [
      "experiments_app_env_status_idx",
      "SELECT id FROM experiments WHERE app_id = ? AND environment_id = ? AND status = ?",
      [appId, environmentId, "draft"],
    ],
    [
      "runs_app_env_status_idx",
      "SELECT id FROM runs WHERE app_id = ? AND environment_id = ? AND status = ?",
      [appId, environmentId, "ended"],
    ],
    [
      "privacy_requests_org_app_idx",
      "SELECT request_id FROM privacy_requests WHERE org_id = ? AND app_id = ?",
      [seed.a.orgId, appId],
    ],
    [
      "targeting_rules_app_segment_idx",
      "SELECT id FROM targeting_rules WHERE app_id = ? AND segment_id = ?",
      [appId, "seg_1"],
    ],
    [
      "api_keys_app_env_idx",
      "SELECT key_id FROM api_keys WHERE app_id = ? AND environment_id = ?",
      [appId, environmentId],
    ],
    ["api_keys_key_hash_unique", "SELECT key_id FROM api_keys WHERE key_hash = ?", ["hash_1"]],
    [
      "client_keys_app_env_idx",
      "SELECT key_id FROM client_keys WHERE app_id = ? AND environment_id = ?",
      [appId, environmentId],
    ],
    [
      "experiment_conclusions_app_exp_idx",
      "SELECT id FROM experiment_conclusions WHERE app_id = ? AND experiment_id = ?",
      [appId, seed.a.experimentId],
    ],
    [
      "event_definition_versions_app_idx",
      "SELECT id FROM event_definition_versions WHERE app_id = ?",
      [appScope(seed.a.appId).appId],
    ],
    ["run_srm_alarms_app_idx", "SELECT run_id FROM run_srm_alarms WHERE app_id = ?", [appId]],
    [
      "conclusion_approval_requests_app_idx",
      "SELECT conclusion_id FROM conclusion_approval_requests WHERE app_id = ?",
      [appId],
    ],
  ] as const;
}

it("runs minute and daily scheduled probes with zero full-table scans", async () => {
  await seedScheduledProbeTables();
  for (const includeMinuteReads of [true, false]) {
    const observed = observeD1(local.d1);
    await createRepository(observed.database).scheduledDueWork({
      now: NOW,
      privacyUpdatedBefore: NOW,
      rotationUpdatedBefore: NOW,
      appDeletionUpdatedBefore: NOW,
      includeMinuteReads,
    });
    const plans = await Promise.all(
      observed.queries.map(async (query, index) => {
        const plan = await explain(query);
        assertNoFullTableScan(
          plan,
          `${includeMinuteReads ? "minute" : "daily"} statement #${index}`,
        );
        return plan;
      }),
    );
    expect(plans[0]).toContain("privacy_jobs_reconcile_status_idx");
    expect(plans[0]).toContain("privacy_jobs_running_lease_idx");
    expect(plans[1]).toContain("privacy_jobs_artifact_expiry_idx");
    expect(plans[2]).toContain("personal_access_token_rotations_active_updated_idx");
    expect(plans[3]).toContain("personal_access_token_rotations_pending_idx");
    expect(plans[4]).toContain("personal_access_token_step_up_uses_retention_idx");
    expect(plans[4]).toContain("pat_rotations_step_up_jti_idx");
    expect(plans[5]).toContain("environments_expires_at_idx");
    expect(plans[6]).toContain("control_plane_audit_events_pending_idx");
    expect(plans[7]).toContain("sentry_installations_due_idx");
    if (includeMinuteReads) expect(plans.join("\n")).toContain("app_deletion_sagas_unfinished_idx");
  }
});

it("keeps probeScheduledDueWork reads flat as completed and non-partial history grows", async () => {
  const measure = async () => {
    const observed = observeD1(local.d1);
    await createRepository(observed.database).scheduledDueWork({
      now: NOW,
      privacyUpdatedBefore: NOW,
      rotationUpdatedBefore: NOW,
      appDeletionUpdatedBefore: NOW,
      includeMinuteReads: true,
    });
    return observed.batchRowsRead[0];
  };
  const before = await measure();
  for (let i = 0; i < 40; i += 1) {
    await local.d1.batch([
      local.d1
        .prepare(
          "INSERT INTO environments (id, app_id, key, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(`env_perm_${i}`, seed.a.appId, `perm-${i}`, `Perm ${i}`, PAST, PAST),
      local.d1
        .prepare(
          "INSERT INTO control_plane_audit_events (event_id, app_id, organization_id, action, resource_type, resource_id, outcome, changes_json, changed_at, forwarded_at) VALUES (?, ?, ?, 'flag.update', 'flag', ?, 'ok', '{}', ?, ?)",
        )
        .bind(`evt_done_${i}`, seed.a.appId, seed.a.orgId, seed.a.flagId, PAST, NOW),
      local.d1
        .prepare(
          "INSERT INTO privacy_requests (request_id, org_id, app_id, request_type, subject_type, subject_ref, requested_by, status, received_at, ack_due_at, response_due_at, completed_at) VALUES (?, ?, ?, 'export', 'entity', '[\"h\"]', 'user_a', 'completed', ?, ?, ?, ?)",
        )
        .bind(`req_done_${i}`, seed.a.orgId, seed.a.appId, PAST, NOW, LATER, NOW),
      local.d1
        .prepare(
          "INSERT INTO privacy_jobs (job_id, request_id, kind, status, store_status_json, identity_version, created_at, updated_at) VALUES (?, ?, 'export', 'completed', '{}', 'v1', ?, ?)",
        )
        .bind(`job_done_${i}`, `req_done_${i}`, PAST, NOW),
      local.d1
        .prepare(
          "INSERT INTO app_deletion_sagas (app_id, generation_id, phase, created_at, updated_at) VALUES (?, 'generation', 'complete', ?, ?)",
        )
        .bind(`app_done_${i}`, PAST, PAST),
    ]);
  }
  expect(await measure()).toEqual(before);
});

it("uses app_memberships_user_id_idx for listAppMembershipsWithAppForUser", async () => {
  await local.d1
    .prepare(
      "INSERT INTO app_memberships (app_id, user_id, role, created_at) VALUES (?, 'user_hot', 'admin', ?)",
    )
    .bind(seed.a.appId, NOW)
    .run();
  const observed = observeD1(local.d1);
  const rows = await createRepository(observed.database).identity.listAppMembershipsWithAppForUser(
    "user_hot",
    [seed.a.orgId, seed.b.orgId],
  );
  expect(rows).toHaveLength(1);
  const query = observed.queries[0];
  if (!query) throw new Error("listAppMembershipsWithAppForUser did not prepare a query");
  const plan = await explain(query);
  assertNoFullTableScan(plan, "listAppMembershipsWithAppForUser");
  expect(plan).toContain("app_memberships_user_id_idx (user_id=?)");
});

it("runs readFlagSnapshotInputs with indexed lookups across every batch statement", async () => {
  const scope = envScope(seed.a.appId, seed.a.environmentId);
  const observed = observeD1(local.d1);
  const snapshot = await createRepository(observed.database).flags.readFlagSnapshotInputs(
    scope,
    seed.a.flagId,
  );
  expect(snapshot?.flag.id).toBe(seed.a.flagId);
  expect(observed.queries).toHaveLength(5);
  for (const [index, query] of observed.queries.entries()) {
    assertNoFullTableScan(await explain(query), `readFlagSnapshotInputs statement #${index}`);
  }
});

it("uses expiry and verification indexes in purgeExpiredClaimArtifacts", async () => {
  await local.d1.batch([
    local.d1
      .prepare(
        "INSERT INTO claim_verifications (id, provisional_user_hash, email_hash, expires_at, created_at) VALUES ('ver_1', 'u_hash', 'e_hash', ?, ?)",
      )
      .bind(PAST, PAST),
    local.d1
      .prepare(
        "INSERT INTO claim_idempotency (key_hash, verification_id, provisional_user_hash, email_hash, organization_hash, app_hash, verified_user_hash, expires_at) VALUES ('k_1', 'ver_1', 'u_hash', 'e_hash', 'o_hash', 'a_hash', 'v_hash', ?)",
      )
      .bind(PAST),
  ]);
  const observed = observeD1(local.d1);
  await createRepository(observed.database).claim.purgeExpiredClaimArtifacts({
    now: NOW,
    limit: 10,
  });
  const plans = await Promise.all(observed.queries.map((query) => explain(query)));
  for (const [index, plan] of plans.entries()) {
    assertNoFullTableScan(plan, `purgeExpiredClaimArtifacts statement #${index}`);
  }
  expect(plans.some((plan) => plan.includes("claim_idempotency_expires_at_idx"))).toBe(true);
  expect(plans.some((plan) => plan.includes("claim_verifications_expires_at_idx"))).toBe(true);
  expect(plans.some((plan) => plan.includes("claim_idempotency_verification_id_idx"))).toBe(true);
});

it("uses organizations_provisional_expiry_idx in reapExpiredProvisionalOrganizations", async () => {
  await local.d1
    .prepare(
      "INSERT INTO organizations (id, name, slug, plan, is_provisional, demo_expires_at, created_at, updated_at) VALUES ('org_demo_exp', 'Demo', 'demo-exp', 'free', 1, ?, ?, ?)",
    )
    .bind(PAST, PAST, PAST)
    .run();
  const observed = observeD1(local.d1);
  const result = await createRepository(
    observed.database,
  ).identity.reapExpiredProvisionalOrganizations(NOW);
  expect(result).toEqual({ candidates: 1, reaped: 1 });
  const candidateQuery = observed.queries[0];
  if (!candidateQuery) throw new Error("reapExpiredProvisionalOrganizations prepared no query");
  const plan = await explain(candidateQuery);
  assertNoFullTableScan(plan, "reapExpiredProvisionalOrganizations candidate query");
  expect(plan).toContain("organizations_provisional_expiry_idx");
});

it("uses scoped and cascade indexes and enforces api_keys_key_hash_unique", async () => {
  for (const [indexName, sqlText, values] of scopedIndexChecks()) {
    const plan = await explain({ sql: sqlText, values: [...values] });
    assertNoFullTableScan(plan, indexName);
    expect(plan, `${indexName} was not used:\n${plan}`).toContain(indexName);
  }
  await local.d1
    .prepare(
      "INSERT INTO api_keys (key_id, app_id, environment_id, key_hash, scopes, created_at) VALUES ('k_a', ?, ?, 'dup_hash', '[]', ?)",
    )
    .bind(seed.a.appId, seed.a.environmentId, NOW)
    .run();
  await expect(
    local.d1
      .prepare(
        "INSERT INTO api_keys (key_id, app_id, environment_id, key_hash, scopes, created_at) VALUES ('k_b', ?, ?, 'dup_hash', '[]', ?)",
      )
      .bind(seed.b.appId, seed.b.environmentId, NOW)
      .run(),
  ).rejects.toThrow(/UNIQUE constraint failed: api_keys\.key_hash/);
});
