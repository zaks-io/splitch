import { appScope, createRepository } from "@splitch/db";
import { expect, it } from "vitest";
import {
  assertFlagCreateSnapshotFits,
  assertVariantCreateSnapshotFits,
  assertVariantUpdateSnapshotFits,
} from "../src/config-store-catalog-snapshot-size";
import { ids, NOW, seedConfigGraph } from "../src/config-store-fixture-data";
import {
  assertSegmentEnvironmentsSnapshotFit,
  utf8ByteLength,
} from "../src/config-store-snapshot-size";
import { countD1Prepares } from "../src/d1-prepare-count-fixture";
import { makePoolBindings } from "./pool-bindings";

const FLAG_ID = "flag_fanout_1";
const VARIANT_ID = "var_fanout_1";
const SEGMENT_ID = "segment_fanout";
const FLAG_COUNT = 361;
const LIVE_ENVIRONMENT_COUNT = 55;

it("bounds App-wide preflights over 55 live Environments and 361 Flags", async () => {
  const { d1, dispose } = await makePoolBindings();
  try {
    await seedConfigGraph(d1);
    await seedFanout(d1);
    const counted = countD1Prepares(d1);
    const repo = createRepository(counted.d1);
    const environments = await repo.identity.listEnvironments(appScope(ids.appId));
    expect(environments).toHaveLength(LIVE_ENVIRONMENT_COUNT + 1);
    expect(await repo.flags.flags.findMany(appScope(ids.appId))).toHaveLength(FLAG_COUNT);
    const variant = { id: "var_new", name: "on", value: true };
    const preflights = {
      "Flag create": () =>
        assertFlagCreateSnapshotFits(
          repo,
          ids.appId,
          NOW,
          { id: "flag_new", key: "new-flag", defaultVariantId: variant.id },
          [{ id: variant.id, input: variant }],
        ),
      "Variant add": () => assertVariantCreateSnapshotFits(repo, ids.appId, NOW, FLAG_ID, variant),
      "Variant update": () =>
        assertVariantUpdateSnapshotFits(repo, ids.appId, NOW, FLAG_ID, VARIANT_ID, "off", {
          name: "off",
          value: false,
          description: "Updated",
        }),
      "Segment update": () =>
        assertSegmentEnvironmentsSnapshotFit(
          repo,
          ids.appId,
          environments.map(({ id }) => id),
          NOW,
          SEGMENT_ID,
          [{ attribute: "plan", operator: "eq", value: "pro" }],
        ),
    };
    const queries: Record<string, number> = {};
    for (const [operation, preflight] of Object.entries(preflights)) {
      counted.reset();
      await preflight();
      queries[operation] = counted.count();
    }
    console.info("Snapshot preflight D1 statements", queries);
    // One Environment list, three App reads, and three reads per live Environment.
    // The one Environment with a running Experiment needs one additional Run read.
    const expected = 4 + 3 * LIVE_ENVIRONMENT_COUNT + 1;
    expect(queries).toEqual({
      "Flag create": expected,
      "Variant add": expected,
      "Variant update": expected,
      "Segment update": expected,
    });
  } finally {
    await dispose();
  }
});

it.each(["", "ASCII", "éñ", "漢字", "😀🧪", "aé漢😀z", "\ud800", "\udc00", "\ud800a"])(
  "counts exact UTF-8 bytes for %j",
  (value) => {
    expect(utf8ByteLength(value)).toBe(new TextEncoder().encode(value).byteLength);
  },
);

async function seedFanout(d1: D1Database): Promise<void> {
  const numbers = "WITH RECURSIVE n(x) AS (VALUES (1) UNION ALL SELECT x + 1 FROM n WHERE x < ?)";
  await d1.batch([
    d1
      .prepare(`${numbers}
      INSERT INTO environments
        (id, app_id, key, name, expires_at, synced_from_environment_id, synced_at, created_at, updated_at)
      SELECT 'env_fanout_' || x, ?, 'fanout-' || x, 'Fixture',
        CASE WHEN x <= 3 THEN NULL WHEN x = 54 THEN ? ELSE ? END,
        CASE WHEN x > 3 THEN ? END, CASE WHEN x > 3 THEN ? END, ?, ? FROM n`)
      .bind(54, ids.appId, NOW, "2026-07-02T20:00:00.000Z", ids.devEnvironmentId, NOW, NOW, NOW),
    d1
      .prepare(`${numbers}
      INSERT INTO flags (id, app_id, key, name, default_variant_id, lifecycle_class, created_at, updated_at)
      SELECT 'flag_fanout_' || x, ?, 'fanout-' || x, 'Fixture', 'var_fanout_' || x, 'ops', ?, ? FROM n`)
      .bind(FLAG_COUNT - 1, ids.appId, NOW, NOW),
    d1
      .prepare(`${numbers}
      INSERT INTO variants (id, flag_id, name, value, created_at)
      SELECT 'var_fanout_' || x, 'flag_fanout_' || x, 'off', 'false', ? FROM n`)
      .bind(FLAG_COUNT - 1, NOW),
    d1
      .prepare(`
      INSERT INTO flag_configs
        (id, app_id, environment_id, flag_id, enabled, available_variant_names, default_variant_id, created_at, updated_at)
      SELECT e.id || ':' || f.id, e.app_id, e.id, f.id, 0, '[]', f.default_variant_id, ?, ?
      FROM environments e JOIN flags f ON f.app_id = e.app_id
      WHERE e.app_id = ? AND f.id != ?`)
      .bind(NOW, NOW, ids.appId, ids.flagId),
    d1
      .prepare(`
      INSERT INTO segments (id, app_id, name, conditions, created_at, updated_at)
      VALUES (?, ?, 'Fixture', ?, ?, ?)`)
      .bind(
        SEGMENT_ID,
        ids.appId,
        JSON.stringify([{ attribute: "plan", operator: "eq", value: "free" }]),
        NOW,
        NOW,
      ),
    d1
      .prepare(`
      INSERT INTO targeting_rules
        (id, app_id, environment_id, flag_id, priority, conditions, segment_id, variant_id, created_at, updated_at)
      SELECT 'rule_fanout', app_id, id, ?, 0, '[]', ?, ?, ?, ? FROM environments WHERE app_id = ?`)
      .bind(FLAG_ID, SEGMENT_ID, VARIANT_ID, NOW, NOW, ids.appId),
    d1.prepare("UPDATE experiments SET status = 'running' WHERE id = ?").bind(ids.experimentId),
  ]);
}
