import { and, eq, gt, lte, sql } from "drizzle-orm";
import { runSnapshotDeliveries, runStartResets } from "../schema/run-snapshot-deliveries";
import type { Db } from "./client";
import { assertMintedScope, type EnvScope, type TenantScope } from "./scope";

const deliveries = runSnapshotDeliveries;

export function dueRunSnapshotDeliveries(now: string) {
  return lte(deliveries.dueAt, now);
}

export function readRunStartReset(db: Db, scope: TenantScope) {
  assertMintedScope(scope);
  return db
    .select({ resetId: runStartResets.resetId, blocked: runStartResets.blocked })
    .from(runStartResets)
    .where(eq(runStartResets.appId, scope.appId))
    .get();
}

export function makeRunSnapshotDeliveryRepo(db: Db) {
  function scopedRun(scope: EnvScope, runId: string) {
    assertMintedScope(scope);
    return and(
      eq(deliveries.appId, scope.appId),
      eq(deliveries.environmentId, scope.environmentId),
      eq(deliveries.runId, runId),
    );
  }

  return {
    startReset: (scope: TenantScope) => readRunStartReset(db, scope),
    // System sweep. Only scoped claims can read payloads or change delivery state.
    listDue(now: string, limit: number) {
      return db
        .select({
          appId: deliveries.appId,
          environmentId: deliveries.environmentId,
          runId: deliveries.runId,
          experimentId: deliveries.experimentId,
        })
        .from(deliveries)
        .where(dueRunSnapshotDeliveries(now))
        .orderBy(deliveries.dueAt, deliveries.runId)
        .limit(limit)
        .all();
    },
    claim(scope: EnvScope, runId: string, now: string, leaseUntil: string) {
      return db
        .update(deliveries)
        .set({ attempt: sql`${deliveries.attempt} + 1`, dueAt: leaseUntil })
        .where(and(scopedRun(scope, runId), dueRunSnapshotDeliveries(now)))
        .returning({ payload: deliveries.payload, attempt: deliveries.attempt })
        .get();
    },
    async ownsClaim(scope: EnvScope, runId: string, attempt: number, now: string) {
      return Boolean(
        await db
          .select({ runId: deliveries.runId })
          .from(deliveries)
          .where(
            and(
              scopedRun(scope, runId),
              eq(deliveries.attempt, attempt),
              gt(deliveries.dueAt, now),
            ),
          )
          .get(),
      );
    },
    async acknowledge(scope: EnvScope, runId: string, attempt: number) {
      return Boolean(
        await db
          .delete(deliveries)
          .where(and(scopedRun(scope, runId), eq(deliveries.attempt, attempt)))
          .returning({ runId: deliveries.runId })
          .get(),
      );
    },
    async retry(scope: EnvScope, runId: string, attempt: number, dueAt: string) {
      return Boolean(
        await db
          .update(deliveries)
          .set({ dueAt })
          .where(and(scopedRun(scope, runId), eq(deliveries.attempt, attempt)))
          .returning({ runId: deliveries.runId })
          .get(),
      );
    },
  };
}
