import { and, asc, eq } from "drizzle-orm";
import { environmentSnapshotDeletions } from "../schema/environment-snapshots";
import type { Db } from "./client";
import type { EnvScope, TenantScope } from "./scope";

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
