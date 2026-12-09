import { MAX_CONFIG_SNAPSHOT_BYTES } from "@splitch/contracts";
import { createRepository, envScope } from "@splitch/db";
import { expect } from "vitest";
import { measureEnvironmentSnapshotBytes } from "../src/config-store-snapshot-size";
import { buildEvaluationEnvironmentSnapshot } from "../src/integration-snapshot";

const PAD_CHUNK_BYTES = 512 * 1024;
const PAD_FLAG_KEY = "__snapshot_capacity_pad__";

export async function reserveSnapshotCapacity(
  d1: D1Database,
  environmentId: string,
  remainingBytes: number,
) {
  const targetBytes = MAX_CONFIG_SNAPSHOT_BYTES - remainingBytes;
  const envRow = await d1
    .prepare("SELECT app_id, config_version FROM environments WHERE id = ?")
    .bind(environmentId)
    .first<{ app_id: string; config_version: number }>();
  if (!envRow) throw new Error(`Missing Environment "${environmentId}"`);
  const appId = envRow.app_id;
  const originalConfigVersion = envRow.config_version;
  const now = "2026-01-01T00:00:00.000Z";
  const flagId = `flag_pad_${environmentId}`;
  const variantId = `var_pad_${environmentId}`;
  const configId = `cfg_pad_${environmentId}`;

  await d1
    .prepare(
      `INSERT OR IGNORE INTO flags (id, app_id, key, name, default_variant_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(flagId, appId, PAD_FLAG_KEY, "Snapshot capacity pad", variantId, now, now)
    .run();
  await d1
    .prepare(
      `INSERT OR IGNORE INTO variants (id, flag_id, name, value, created_at)
       VALUES (?, ?, 'control', 'true', ?)`,
    )
    .bind(variantId, flagId, now)
    .run();
  await d1
    .prepare(
      `INSERT OR IGNORE INTO flag_configs
       (id, app_id, environment_id, flag_id, enabled, available_variant_names, default_variant_id, rollout, created_at, updated_at, version)
       VALUES (?, ?, ?, ?, 0, '[]', ?, NULL, ?, ?, 1)`,
    )
    .bind(configId, appId, environmentId, flagId, variantId, now, now)
    .run();

  let priority = 10_000;
  const initial = await measuredSnapshotBytes(d1, environmentId);
  const chunkPayload = JSON.stringify([
    { attribute: "pad", operator: "eq", value: "a".repeat(PAD_CHUNK_BYTES) },
  ]);
  const approxRuleBytes = PAD_CHUNK_BYTES + 220;
  const fullChunks = Math.max(0, Math.floor((targetBytes - initial - 4096) / approxRuleBytes));
  for (let i = 0; i < fullChunks; i += 1) {
    const ruleId = `rule_pad_${environmentId}_${priority}`;
    await d1
      .prepare(
        `INSERT INTO targeting_rules (id, app_id, environment_id, flag_id, priority, conditions, variant_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(ruleId, appId, environmentId, flagId, priority, chunkPayload, variantId, now, now)
      .run();
    priority += 1;
  }

  const finalRuleId = `rule_pad_${environmentId}_exact`;
  await d1
    .prepare(
      `INSERT INTO targeting_rules (id, app_id, environment_id, flag_id, priority, conditions, variant_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      finalRuleId,
      appId,
      environmentId,
      flagId,
      priority,
      JSON.stringify([{ attribute: "pad", operator: "eq", value: "" }]),
      variantId,
      now,
      now,
    )
    .run();
  const baseWithFinal = await measuredSnapshotBytes(d1, environmentId);
  const delta = targetBytes - baseWithFinal;
  if (delta < 0) {
    throw new Error(
      `reserveSnapshotCapacity overshot target by ${-delta} bytes (target=${targetBytes}, actual=${baseWithFinal})`,
    );
  }
  await d1
    .prepare("UPDATE targeting_rules SET conditions = ? WHERE id = ?")
    .bind(
      JSON.stringify([{ attribute: "pad", operator: "eq", value: "a".repeat(delta) }]),
      finalRuleId,
    )
    .run();
  await d1
    .prepare("UPDATE environments SET config_version = ? WHERE id = ?")
    .bind(originalConfigVersion, environmentId)
    .run();
  const actual = await measuredSnapshotBytes(d1, environmentId);
  if (actual !== targetBytes) {
    throw new Error(
      `reserveSnapshotCapacity mismatch: expected ${targetBytes} bytes, got ${actual}`,
    );
  }
}

export async function measuredSnapshotBytes(d1: D1Database, environmentId: string) {
  const envRow = await d1
    .prepare("SELECT app_id FROM environments WHERE id = ?")
    .bind(environmentId)
    .first<{ app_id: string }>();
  if (!envRow) throw new Error(`Missing Environment "${environmentId}"`);
  const repo = createRepository(d1);
  const snapshot = await buildEvaluationEnvironmentSnapshot(
    repo,
    envScope(envRow.app_id, environmentId),
    Number.MAX_SAFE_INTEGER,
  );
  return measureEnvironmentSnapshotBytes(snapshot);
}

export const snapshotCapacityIssue = {
  code: "ENVIRONMENT_SNAPSHOT_TOO_LARGE",
  message: expect.stringContaining("20 MiB"),
};

export function largeRules(count: number, flagId: string, variantId: string) {
  const value = "ø".repeat(512 * 1024);
  return Array.from({ length: count }, (_, priority) => ({
    id: `rule-big-${priority}`,
    flagId,
    priority,
    variantId,
    conditions: [{ attribute: "name", operator: "eq" as const, value }],
  }));
}
