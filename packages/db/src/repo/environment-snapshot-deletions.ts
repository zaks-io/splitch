import { and, asc, eq, sql } from "drizzle-orm";
import { environmentSnapshotDeletions } from "../schema/environment-snapshots";
import type { Db } from "./client";
import { assertMintedScope, type EnvScope, type TenantScope } from "./scope";

export function makeEnvironmentSnapshotDeletionRepo(db: Db) {
  const pending = (condition?: ReturnType<typeof and>) =>
    db
      .select()
      .from(environmentSnapshotDeletions)
      .where(condition)
      .orderBy(
        asc(environmentSnapshotDeletions.queuedAt),
        asc(environmentSnapshotDeletions.appId),
        asc(environmentSnapshotDeletions.environmentId),
      );
  return {
    async trackPublication(scope: EnvScope, retiredVersion: number) {
      assertMintedScope(scope);
      const row = await db.get<{ environment_id: string }>(sql`
        INSERT INTO environment_snapshot_totals (environment_id, envelope_bytes, publication_started)
        SELECT e.id, snapshot.envelope_bytes, 1 FROM environments e
        JOIN environment_snapshot_envelopes snapshot ON snapshot.environment_id = e.id
        WHERE e.app_id = ${scope.appId} AND e.id = ${scope.environmentId}
          AND e.config_version > ${retiredVersion}
        ON CONFLICT(environment_id) DO UPDATE SET publication_started = 1
        RETURNING environment_id`);
      if (!row)
        throw new Error("config-store: Environment is missing or its snapshot version was retired");
    },
    listDue(limit: number) {
      return pending().limit(limit);
    },
    listForEnvironment(scope: EnvScope) {
      return pending(
        and(
          eq(environmentSnapshotDeletions.appId, scope.appId),
          eq(environmentSnapshotDeletions.environmentId, scope.environmentId),
        ),
      ).limit(1);
    },
    listForApp(scope: TenantScope, limit: number) {
      return pending(eq(environmentSnapshotDeletions.appId, scope.appId)).limit(limit);
    },
    async requeue(scope: EnvScope) {
      assertMintedScope(scope);
      await db
        .update(environmentSnapshotDeletions)
        .set({ queuedAt: sql`max(unixepoch() + 1, ${environmentSnapshotDeletions.queuedAt} + 1)` })
        .where(
          and(
            eq(environmentSnapshotDeletions.appId, scope.appId),
            eq(environmentSnapshotDeletions.environmentId, scope.environmentId),
          ),
        );
    },
    async acknowledge(scope: EnvScope) {
      await db
        .delete(environmentSnapshotDeletions)
        .where(
          and(
            eq(environmentSnapshotDeletions.appId, scope.appId),
            eq(environmentSnapshotDeletions.environmentId, scope.environmentId),
          ),
        );
    },
  };
}
