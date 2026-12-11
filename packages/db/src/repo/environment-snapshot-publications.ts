import { and, eq, lte, sql } from "drizzle-orm";
import {
  environments,
  environmentSnapshotPublications as publications,
  runStartResets,
  environmentSnapshotState as snapshotState,
} from "../schema/index";
import type { Db } from "./client";
import { assertMintedScope, type EnvScope, type TenantScope } from "./scope";

export function dueEnvironmentSnapshotPublications(now: number) {
  return and(
    lte(publications.dueAt, now),
    sql`NOT EXISTS (
    SELECT 1 FROM ${runStartResets} WHERE ${runStartResets.appId} = ${publications.appId} AND ${runStartResets.blocked} = 1
  )`,
  );
}

export function makeEnvironmentSnapshotPublicationRepo(db: Db) {
  function inEnvironment(scope: EnvScope) {
    assertMintedScope(scope);
    return and(
      eq(publications.appId, scope.appId),
      eq(publications.environmentId, scope.environmentId),
    );
  }

  return {
    listStarted(scope: TenantScope, now: string) {
      assertMintedScope(scope);
      return db
        .select({ environmentId: environments.id })
        .from(environments)
        .innerJoin(snapshotState, eq(snapshotState.environmentId, environments.id))
        .where(
          and(
            eq(environments.appId, scope.appId),
            eq(snapshotState.publicationStarted, 1),
            sql`(${environments.expiresAt} IS NULL OR ${environments.expiresAt} > ${now})`,
          ),
        )
        .all();
    },
    listPendingActivations(scope: EnvScope) {
      return db
        .select({ experimentId: publications.targetId, version: publications.version })
        .from(publications)
        .where(and(inEnvironment(scope), eq(publications.kind, "experiment")))
        .all();
    },
    async hasPendingActivation(scope: EnvScope, experimentId: string) {
      const row = await db
        .select({ version: publications.version })
        .from(publications)
        .where(
          and(
            inEnvironment(scope),
            eq(publications.kind, "experiment"),
            eq(publications.targetId, experimentId),
          ),
        )
        .get();
      return row !== undefined;
    },
    async acknowledge(scope: EnvScope, version: number) {
      await db
        .delete(publications)
        .where(and(inEnvironment(scope), lte(publications.version, version)));
    },
    // The cron fallback only visits Environments with committed work.
    listDue(now: number, limit: number) {
      const due = db.$with("due_publications").as(
        db
          .select({
            appId: publications.appId,
            environmentId: publications.environmentId,
          })
          .from(publications)
          .where(dueEnvironmentSnapshotPublications(now))
          .orderBy(publications.dueAt, publications.appId, publications.environmentId)
          .limit(limit),
      );
      return db
        .with(due)
        .selectDistinct({
          appId: due.appId,
          environmentId: due.environmentId,
          version: environments.configVersion,
        })
        .from(due)
        .innerJoin(
          environments,
          and(eq(environments.id, due.environmentId), eq(environments.appId, due.appId)),
        )
        .all();
    },
    async defer(scope: EnvScope, version: number, dueAt: number) {
      await db
        .update(publications)
        .set({ dueAt })
        .where(and(inEnvironment(scope), lte(publications.version, version)));
    },
  };
}
