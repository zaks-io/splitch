import { afterEach, beforeEach, expect, it } from "vitest";
import { createRepository, envScope } from "../index";
import {
  DELIVERY_PROVIDERS,
  deliveryTable,
  insertDelivery,
  insertInstallation,
  LATER,
  NOW,
  observeD1,
} from "./delivery-claim-fixture";
import { createLocalD1, type LocalD1 } from "./test-d1-pool";
import { type SeededTenants, seedTwoTenants } from "./test-seed";

let local: LocalD1;
let seed: SeededTenants;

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

it.each(DELIVERY_PROVIDERS)(
  "keeps %s listInstallations and App-delete delivery cleanup scoped and flat under unrelated history",
  async (provider) => {
    const scopeB = envScope(seed.b.appId, seed.b.environmentId);
    const table = deliveryTable(provider);
    const indexName =
      provider === "convex"
        ? "config_webhook_delivery_scope_idx"
        : "cloudflare_config_delivery_scope_idx";
    await insertInstallation(local.d1, seed, provider, "inst_a", "a");
    await insertDelivery(local.d1, seed, provider, "inst_a", 1);

    const measureList = async () => {
      const observed = observeD1(local.d1);
      await createRepository(observed.database)[provider].listInstallations(scopeB);
      return { queries: observed.queries, rowsRead: observed.batchRowsRead[0] };
    };
    const beforeList = await measureList();
    const deleteStatement = () =>
      local.d1.prepare(`DELETE FROM ${table} WHERE app_id = ?`).bind(seed.b.appId);
    const beforeDelete = await deleteStatement().run();

    for (let version = 2; version <= 101; version += 1) {
      await insertDelivery(local.d1, seed, provider, "inst_a", version);
    }
    await local.d1
      .prepare(
        `UPDATE ${table} SET state = CASE environment_version % 3 WHEN 0 THEN 'delivered' WHEN 1 THEN 'terminal' ELSE 'suppressed' END WHERE environment_version > 1`,
      )
      .run();

    const afterList = await measureList();
    const afterDelete = await deleteStatement().run();
    expect(afterList.rowsRead).toEqual(beforeList.rowsRead);
    expect(afterDelete.meta.rows_read).toBe(beforeDelete.meta.rows_read);

    const healthQuery = afterList.queries[1];
    if (!healthQuery) throw new Error("listInstallations did not prepare delivery health query");
    const listPlan = await explain(healthQuery);
    expect(listPlan).toContain(
      `SEARCH ${table} USING INDEX ${indexName} (app_id=? AND environment_id=?)`,
    );
    expect(listPlan).not.toMatch(new RegExp(`SCAN ${table}`));

    const deletePlan = await explain({
      sql: `DELETE FROM ${table} WHERE app_id = ?`,
      values: [seed.b.appId],
    });
    expect(deletePlan).toContain(indexName);
    expect(deletePlan).not.toMatch(new RegExp(`SCAN ${table}`));
  },
);

it("keeps Cloudflare nextDeliveryWakeAt scoped and flat across unrelated Apps and delivered history", async () => {
  const scopeB = envScope(seed.b.appId, seed.b.environmentId);
  await insertInstallation(local.d1, seed, "cloudflare", "inst_a", "a");
  await insertInstallation(local.d1, seed, "cloudflare", "inst_b", "b");

  const seedHistory = async (start: number, end: number) => {
    for (let version = start; version <= end; version += 1) {
      await insertDelivery(local.d1, seed, "cloudflare", "inst_a", version);
      await local.d1
        .prepare(
          `INSERT INTO cloudflare_config_deliveries (
            delivery_id, installation_id, app_id, environment_id, environment_version,
            state, next_attempt_at, created_at, delivered_at, completed_at
          ) VALUES (?, 'inst_b', ?, ?, ?, 'delivered', ?, ?, ?, ?)`,
        )
        .bind(`b_done_${version}`, seed.b.appId, seed.b.environmentId, version, NOW, NOW, NOW, NOW)
        .run();
    }
    await local.d1
      .prepare(
        "UPDATE cloudflare_config_deliveries SET state = 'leased', lease_owner = 'other', lease_expires_at = ? WHERE app_id = ?",
      )
      .bind(LATER, seed.a.appId)
      .run();
  };

  const measure = async () => {
    const observed = observeD1(local.d1);
    const wakeAt = await createRepository(
      observed.database,
    ).integrationDeliverySchedule.nextDeliveryWakeAt(scopeB, NOW);
    return { wakeAt, query: observed.queries[0], rowsRead: observed.batchRowsRead[0] };
  };
  await seedHistory(1, 1);
  const before = await measure();
  expect(before.wakeAt).toBeNull();

  await seedHistory(2, 101);
  const after = await measure();
  expect(after.wakeAt).toBeNull();
  expect(after.rowsRead).toEqual(before.rowsRead);
  if (!after.query) throw new Error("nextDeliveryWakeAt did not prepare a query");
  const plan = await explain(after.query);
  expect(plan).toContain(
    "cloudflare_config_delivery_scope_idx (app_id=? AND environment_id=? AND state=?)",
  );
  expect(plan).not.toContain("cloudflare_config_delivery_lease_idx");
});
