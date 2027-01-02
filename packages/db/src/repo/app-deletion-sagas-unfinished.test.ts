import { afterEach, beforeEach, expect, it } from "vitest";
import { createRepository } from "../index";
import { observeD1 } from "./delivery-claim-fixture";
import { createLocalD1, type LocalD1 } from "./test-d1-pool";

const OLD = "2026-08-19T10:00:00.000Z";
const CUTOFF = "2026-08-19T11:59:00.000Z";
const NOW = "2026-08-19T12:00:00.000Z";

let local: LocalD1;
beforeEach(async () => {
  local = await createLocalD1();
});
afterEach(async () => local.dispose());

async function insert(appId: string, phase: string, updatedAt: string) {
  await local.d1
    .prepare(
      `INSERT INTO app_deletion_sagas (app_id, generation_id, organization_id, actor_id,
         delete_before_ts, phase, created_at, updated_at)
       VALUES (?, 'generation', 'org', 'user', ?, ?, ?, ?)`,
    )
    .bind(appId, OLD, phase, OLD, updatedAt)
    .run();
}

const claim = (limit = 5) =>
  createRepository(local.d1).identity.claimUnfinishedAppDeletionSagas({
    updatedBefore: CUTOFF,
    now: NOW,
    limit,
  });

it("claims only deletions that crossed the D1 boundary and went quiet", async () => {
  await insert("app_started", "started", OLD);
  await insert("app_complete", "complete", OLD);
  await insert("app_active", "d1_deleted", NOW);
  await insert("app_stuck", "d1_deleted", OLD);

  expect(await claim()).toMatchObject([{ appId: "app_stuck", createdAt: OLD, updatedAt: NOW }]);
  expect(await claim()).toEqual([]);
});

it("takes the longest-waiting deletions first", async () => {
  await insert("app_later", "d1_deleted", "2026-08-19T11:00:00.000Z");
  await insert("app_first", "d1_deleted", OLD);

  expect((await claim(1)).map(({ appId }) => appId)).toEqual(["app_first"]);
  expect((await claim(1)).map(({ appId }) => appId)).toEqual(["app_later"]);
});

it("finds its candidates through the unfinished index", async () => {
  const observed = observeD1(local.d1);
  await createRepository(observed.database).identity.claimUnfinishedAppDeletionSagas({
    updatedBefore: CUTOFF,
    now: NOW,
    limit: 5,
  });
  const query = observed.queries[0];
  if (!query) throw new Error("claim did not prepare a query");
  const plan = await local.d1
    .prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
    .bind(...query.values)
    .all<{ detail: string }>();
  const details = plan.results.map(({ detail }) => detail).join("\n");
  expect(details).toContain("app_deletion_sagas_unfinished_idx (updated_at<?)");
  expect(details).not.toMatch(/^SCAN app_deletion_sagas$/m);
});
