import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appScope, createRepository, envScope } from "./index";
import { createLocalD1, type LocalD1 } from "./repo/test-d1-pool";
import { FLAG_CHANGE_NOW as NOW } from "./repo/test-flag-change-fixtures";
import { type SeededTenants, seedTwoTenants } from "./repo/test-seed";

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

let local: LocalD1;
let seed: SeededTenants;
let repo: ReturnType<typeof createRepository>;

beforeEach(async () => {
  local = await createLocalD1();
  seed = await seedTwoTenants(local.d1);
  repo = createRepository(local.d1);
});

afterEach(async () => {
  await local.dispose();
});

describe("0048 delivery triggers emit ISO 8601 UTC timestamps", () => {
  it("writes T...Z timestamps for active Convex and Cloudflare installs and preserves dormant gating", async () => {
    await seedDeliveryInstallations(local.d1, seed);
    await local.d1
      .prepare("UPDATE environments SET config_version = config_version + 1 WHERE id = ?")
      .bind(seed.a.environmentId)
      .run();

    const convexRows = await local.d1
      .prepare(
        "SELECT installation_id, created_at, next_attempt_at FROM config_webhook_deliveries WHERE app_id = ?",
      )
      .bind(seed.a.appId)
      .all<{ installation_id: string; created_at: string; next_attempt_at: string }>();
    expect(convexRows.results).toHaveLength(1);
    expect(convexRows.results[0]?.installation_id).toBe("11111111-1111-4111-8111-111111111111");
    expect(convexRows.results[0]?.created_at).toMatch(ISO_UTC);
    expect(convexRows.results[0]?.next_attempt_at).toMatch(ISO_UTC);

    const cfRows = await local.d1
      .prepare(
        "SELECT created_at, next_attempt_at FROM cloudflare_config_deliveries WHERE app_id = ?",
      )
      .bind(seed.a.appId)
      .all<{ created_at: string; next_attempt_at: string }>();
    expect(cfRows.results).toHaveLength(1);
    expect(cfRows.results[0]?.created_at).toMatch(ISO_UTC);
    expect(cfRows.results[0]?.next_attempt_at).toMatch(ISO_UTC);

    const createdDay = (convexRows.results[0]?.next_attempt_at ?? "").slice(0, 10);
    const beforeDayDue = await local.d1
      .prepare(
        "SELECT count(*) AS count FROM config_webhook_deliveries WHERE app_id = ? AND next_attempt_at <= ?",
      )
      .bind(seed.a.appId, `${createdDay}T00:00:00.000Z`)
      .first<{ count: number }>();
    const afterDayDue = await local.d1
      .prepare(
        "SELECT count(*) AS count FROM config_webhook_deliveries WHERE app_id = ? AND next_attempt_at <= ?",
      )
      .bind(seed.a.appId, `${createdDay}T23:59:59.999Z`)
      .first<{ count: number }>();
    expect(beforeDayDue?.count).toBe(0);
    expect(afterDayDue?.count).toBe(1);
  });
});

describe("0048 flag_change_events attribution, expanded diffs, and single-write environment kind", () => {
  it("drops flag_change_events_environment_kind and sets temporary_environment in one write", async () => {
    const legacyTrigger = await local.d1
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ?")
      .bind("flag_change_events_environment_kind")
      .first();
    expect(legacyTrigger).toBeNull();

    await seedTemporaryEnvironment(local.d1, seed, "env_temp_a");
    await local.d1
      .prepare(
        `INSERT INTO flag_configs (id, app_id, environment_id, flag_id, enabled, available_variant_names, created_at, updated_at, updated_by, updated_via)
         VALUES ('cfg_temp', ?, 'env_temp_a', ?, 0, '["control"]', ?, ?, 'user_alice', 'web')`,
      )
      .bind(seed.a.appId, seed.a.flagId, NOW, NOW)
      .run();
    await local.d1
      .prepare(
        "UPDATE flag_configs SET enabled = 1, updated_by = 'user_bob', updated_via = 'cli' WHERE id = 'cfg_temp'",
      )
      .run();
    await local.d1
      .prepare(
        `INSERT INTO targeting_rules (id, app_id, environment_id, flag_id, priority, conditions, segment_id, created_at, updated_at)
         VALUES ('rule_temp', ?, 'env_temp_a', ?, 1, '[]', NULL, ?, ?)`,
      )
      .bind(seed.a.appId, seed.a.flagId, NOW, NOW)
      .run();
    await local.d1
      .prepare(
        "INSERT INTO segments (id, app_id, name, conditions, created_at, updated_at) VALUES ('seg_temp', ?, 'Temp', '[]', ?, ?)",
      )
      .bind(seed.a.appId, NOW, NOW)
      .run();
    await local.d1
      .prepare(
        "UPDATE targeting_rules SET segment_id = 'seg_temp', updated_at = ? WHERE id = 'rule_temp'",
      )
      .bind(NOW)
      .run();
    await local.d1.prepare("DELETE FROM targeting_rules WHERE id = 'rule_temp'").run();
    await local.d1.prepare("DELETE FROM flag_configs WHERE id = 'cfg_temp'").run();

    const rows = await local.d1
      .prepare(
        `SELECT action, target_type, actor_ref, actor_via, diff_json, temporary_environment
         FROM flag_change_events
         WHERE app_id = ? AND environment_id = 'env_temp_a'
         ORDER BY seq ASC`,
      )
      .bind(seed.a.appId)
      .all<{
        action: string;
        target_type: string;
        actor_ref: string | null;
        actor_via: string | null;
        diff_json: string | null;
        temporary_environment: number;
      }>();
    expect(rows.results).toHaveLength(5);
    expect(rows.results.every((row) => row.temporary_environment === 1)).toBe(true);
    expect(JSON.parse(rows.results[2]?.diff_json ?? "{}").segmentId).toEqual([null, "seg_temp"]);
    expect(rows.results[4]).toMatchObject({
      action: "deleted",
      target_type: "flag_config",
      actor_ref: null,
      actor_via: null,
    });
  });
});

describe("0048 Flag lifecycle/delete and Run end actor attribution", () => {
  it("captures lifecycle/schema Flag diffs and attributes Run end via ended_by", async () => {
    await local.d1
      .prepare(
        `UPDATE flags
         SET lifecycle_class = 'release', owner = 'team-core', expires_at = '2026-12-31T00:00:00.000Z',
             schema = '{"type":"string"}', updated_by = 'user_bob', updated_at = ?
         WHERE id = ?`,
      )
      .bind(NOW, seed.a.flagId)
      .run();

    const flagDiffRow = await local.d1
      .prepare(
        `SELECT diff_json FROM flag_change_events
         WHERE app_id = ? AND target_type = 'flag' AND action = 'updated'
         ORDER BY seq DESC LIMIT 1`,
      )
      .bind(seed.a.appId)
      .first<{ diff_json: string }>();
    expect(JSON.parse(flagDiffRow?.diff_json ?? "{}")).toMatchObject({
      lifecycleClass: ["ops", "release"],
      owner: [null, "team-core"],
      expiresAt: [null, "2026-12-31T00:00:00.000Z"],
      schema: [null, '{"type":"string"}'],
    });

    const scope = envScope(seed.a.appId, seed.a.environmentId);
    await local.d1
      .prepare("UPDATE experiments SET status = 'running', live_run_id = ? WHERE id = ?")
      .bind(seed.a.runId, seed.a.experimentId)
      .run();
    const ended = await repo.experiments.endRun(scope, {
      experimentId: seed.a.experimentId,
      runId: seed.a.runId,
      expectedLiveRunId: seed.a.runId,
      endedAt: NOW,
      endReason: "rolled_out",
      updatedAt: NOW,
      updatedBy: "user_ender",
    });
    expect(ended.ok).toBe(true);
    if (ended.ok) expect(ended.run.endedBy).toBe("user_ender");

    const runEndLog = await local.d1
      .prepare(
        `SELECT actor_ref, temporary_environment FROM flag_change_events
         WHERE app_id = ? AND target_type = 'run'
         ORDER BY seq DESC LIMIT 1`,
      )
      .bind(seed.a.appId)
      .first<{ actor_ref: string | null; temporary_environment: number }>();
    expect(runEndLog).toEqual({ actor_ref: "user_ender", temporary_environment: 0 });

    await local.d1
      .prepare(
        `INSERT INTO runs (
          id, app_id, environment_id, experiment_id, run_number, status, targeting_key_field,
          targeting_key_type, salt, allocation, variant_set, control_variant_id, targeting_rules,
          confidence_level, decision_family, guardrail_decisions, config_hash, started_at, created_at, created_by
        ) VALUES (
          'run_sys_reset', ?, ?, ?, 2, 'running', 'userId', 'user', 'salt_2', '{}', '[]', ?, '[]',
          0.95, '[]', '[]', 'hash_2', ?, ?, 'user_creator'
        )`,
      )
      .bind(seed.a.appId, seed.a.environmentId, seed.a.experimentId, seed.a.variantId, NOW, NOW)
      .run();
    await local.d1
      .prepare(
        "UPDATE runs SET status = 'ended', ended_at = ?, end_reason = 'identity_reset' WHERE id = 'run_sys_reset'",
      )
      .bind(NOW)
      .run();
    const resetLog = await local.d1
      .prepare(
        `SELECT actor_ref FROM flag_change_events
         WHERE app_id = ? AND target_type = 'run'
         ORDER BY seq DESC LIMIT 1`,
      )
      .bind(seed.a.appId)
      .first<{ actor_ref: string | null }>();
    expect(resetLog?.actor_ref).toBeNull();
  });

  it("records NULL actor_ref when deleteFlagCascade deletes an edited Flag with a code-removal claim", async () => {
    await local.d1
      .prepare(
        `INSERT INTO flags (id, app_id, key, name, lifecycle_class, created_at, updated_at, created_by, updated_by)
         VALUES ('flag_cascade_del', ?, 'cascade-del', 'Cascade Del', 'ops', ?, ?, 'user_alice', 'user_alice')`,
      )
      .bind(seed.a.appId, NOW, NOW)
      .run();
    const deleted = await repo.flags.deleteFlagCascade(
      appScope(seed.a.appId),
      "flag_cascade_del",
      [seed.a.environmentId],
      { codeRemoval: { state: "claimed", reference: "PR #806" } },
    );
    expect(deleted).toBe(true);

    const rows = await local.d1
      .prepare(
        `SELECT action, actor_ref, actor_via, diff_json
         FROM flag_change_events
         WHERE app_id = ? AND flag_id = 'flag_cascade_del' AND action = 'deleted'`,
      )
      .bind(seed.a.appId)
      .all<{
        action: string;
        actor_ref: string | null;
        actor_via: string | null;
        diff_json: string | null;
      }>();
    expect(rows.results).toHaveLength(1);
    expect(rows.results[0]).toMatchObject({
      action: "deleted",
      actor_ref: null,
      actor_via: null,
    });
    expect(JSON.parse(rows.results[0]?.diff_json ?? "{}")).toEqual({
      codeRemoval: { state: "claimed", reference: "PR #806" },
    });
  });
});

async function seedDeliveryInstallations(d1: D1Database, seeded: SeededTenants): Promise<void> {
  await d1
    .prepare(
      `INSERT INTO convex_installations (
        installation_id, app_id, environment_id, callback_url, secret_ciphertext,
        secret_key_version, secret_fingerprint, status, deployment_missing_at, created_at, updated_at
      ) VALUES
        ('11111111-1111-4111-8111-111111111111', ?, ?, 'https://active.convex.site/hook', 'c', 'v1', 'fp1', 'active', NULL, ?, ?),
        ('22222222-2222-4222-8222-222222222222', ?, ?, 'https://dormant.convex.site/hook', 'c', 'v1', 'fp2', 'active', ?, ?, ?)`,
    )
    .bind(
      seeded.a.appId,
      seeded.a.environmentId,
      NOW,
      NOW,
      seeded.a.appId,
      seeded.a.environmentId,
      NOW,
      NOW,
      NOW,
    )
    .run();
  await d1
    .prepare(
      `INSERT INTO cloudflare_installations (
        installation_id, app_id, environment_id, endpoint, secret_ciphertext,
        secret_key_version, secret_fingerprint, status, created_at, updated_at
      ) VALUES ('33333333-3333-4333-8333-333333333333', ?, ?, 'https://cf.example/hook', 'c', 'v1', 'fp3', 'active', ?, ?)`,
    )
    .bind(seeded.a.appId, seeded.a.environmentId, NOW, NOW)
    .run();
}

async function seedTemporaryEnvironment(
  d1: D1Database,
  seeded: SeededTenants,
  envId: string,
): Promise<void> {
  await d1
    .prepare(
      `INSERT INTO environments (
        id, app_id, key, name, expires_at, synced_from_environment_id, synced_at, created_at, updated_at
      ) VALUES (?, ?, 'temp-branch', 'Temp Branch', '2026-12-31T00:00:00.000Z', ?, ?, ?, ?)`,
    )
    .bind(envId, seeded.a.appId, seeded.a.environmentId, NOW, NOW, NOW)
    .run();
}
