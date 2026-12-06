import { and, asc, desc, eq, inArray, isNotNull } from "drizzle-orm";
import { flagConfigs, flags, segments, targetingRules } from "../schema/index";
import { approvalPendingCondition } from "./approval-atomic";
import type { ApprovalCommit } from "./approval-types";
import type { Db } from "./client";
import { makeFlagConfigOps } from "./flag-config-ops";
import { makeCreateFlag } from "./flag-create";
import { makeDeleteFlagCascade } from "./flag-delete-cascade";
import { makeFlagHydrationReads } from "./flag-hydration-reads";
import {
  type FlagDefinitionPatch,
  type FlagLifecycleColumns,
  lifecycleUnchanged,
  makeListExpiredFlagPage,
} from "./flag-lifecycle-reads";
import { makeFlagMultiAppReads } from "./flag-multi-app-reads";
import { makeFlagSnapshotReads } from "./flag-snapshot-reads";
import { makeVariantOps } from "./flag-variant-ops";
import { idBatches } from "./id-batches";
import { appScope, assertMintedScope, type TenantScope } from "./scope";
import { type ReadOptions, scopedTable } from "./scoped-table";

/**
 * Flag-domain repository. App-scoped: flags, segments. Per-Environment:
 * flag_configs, targeting_rules. Variants are the one table with no `app_id`
 * column — the catalog is reached transitively through its parent flag
 * (flag_id → flags.app_id), so variant access is gated by first proving the flag
 * is in the caller's App scope. There is no way to read a variant without that
 * App-scoped flag lookup, so the tenant boundary still holds for the catalog.
 */
export function makeFlagRepo(db: Db) {
  const flagsTable = scopedTable(db, flags, true);
  const flagConfigsTable = scopedTable(db, flagConfigs, true);
  const targetingRulesTable = scopedTable(db, targetingRules, true);
  const segmentsTable = scopedTable(db, segments, true);
  async function flagInScope(scope: TenantScope, flagId: string) {
    return flagsTable.findOne(scope, eq(flags.id, flagId));
  }

  return {
    ...makeFlagMultiAppReads(db),
    ...makeFlagHydrationReads(db),
    ...makeFlagSnapshotReads(db),
    flags: flagsTable,
    // Read/insert only: UPDATEs of flag_configs go through makeFlagConfigOps so
    // every writer bumps `version` (SPL-350). Exposing ScopedTable.update here
    // would let any Repository holder skip the bump and defeat the CAS.
    flagConfigs: {
      findMany: flagConfigsTable.findMany,
      findOne: flagConfigsTable.findOne,
      insert: flagConfigsTable.insert,
    },
    targetingRules: targetingRulesTable,
    segments: segmentsTable,
    listSegments: makeListSegments(segmentsTable),

    /**
     * The App's Flag with this key, or null. Keyed on the `(app_id, key)` unique
     * index, so it costs an index probe whatever the App holds.
     *
     * "Is this key taken" has no honest partial answer, so it is the one Flag
     * read that must never be served from a bounded page of the catalog: a row a
     * LIMIT skipped reads back as "the key is free" and permits a duplicate write
     * (ADR-0036). A keyed lookup removes the scan instead of bounding it.
     */
    getFlagByKey(scope: TenantScope, key: string) {
      return flagsTable.findOne(scope, eq(flags.key, key));
    },

    getFlagCreateByIdempotency(scope: TenantScope, actorId: string, idempotencyKey: string) {
      return flagsTable.findOne(
        scope,
        and(eq(flags.createdBy, actorId), eq(flags.createIdempotencyKey, idempotencyKey)),
      );
    },

    createFlag: makeCreateFlag(db, flagsTable),

    /**
     * With `expectedLifecycle`, the write lands only if the lifecycle columns
     * still hold those values; a miss returns null exactly like a missing Flag,
     * and the caller re-reads to tell the two apart.
     */
    updateFlag(
      scope: TenantScope,
      flagId: string,
      patch: FlagDefinitionPatch,
      expectedLifecycle?: FlagLifecycleColumns,
    ): Promise<typeof flags.$inferSelect | null> {
      const where = expectedLifecycle
        ? and(eq(flags.id, flagId), lifecycleUnchanged(expectedLifecycle))
        : eq(flags.id, flagId);
      return flagsTable.update(scope, patch, where).then((rows) => rows[0] ?? null);
    },

    async completeFlagCreate(
      scope: TenantScope,
      flagId: string,
      createResponse: string,
    ): Promise<void> {
      const rows = await flagsTable.update(scope, { createResponse }, eq(flags.id, flagId));
      if (rows.length !== 1) throw new Error("completeFlagCreate: Flag was not updated");
    },

    removeFlag(scope: TenantScope, flagId: string): Promise<number> {
      return flagsTable.remove(scope, eq(flags.id, flagId));
    },

    deleteFlagCascade: makeDeleteFlagCascade(db, flagInScope),

    ...makeVariantOps(db, flagsTable, flagInScope),

    ...makeFlagConfigOps(db, flagConfigsTable, targetingRulesTable),

    /**
     * One bounded page of the App's Flag catalog, newest first.
     *
     * Exists so the Flag list costs what it renders rather than what the App has
     * accumulated. It is also the surface the Overview's truncation notice sends
     * an operator to, so the App most likely to reach it is exactly the App whose
     * catalog is large — an unbounded read here would move the problem, not fix it.
     *
     * Ordered by `(created_at DESC, id DESC)`. `created_at` is fixed-width
     * ISO-8601 TEXT, so the lexicographic comparison SQLite applies IS the
     * chronological one. `id` is the table's PRIMARY KEY, which makes the pair a
     * TOTAL order: Flags created in one seeded or scripted batch share a
     * `created_at`, and without the tiebreaker which of the tied rows the `LIMIT`
     * dropped would vary between two otherwise identical reads.
     *
     * Ask for one row more than you intend to keep and you learn whether you
     * truncated, rather than inferring it from a full page.
     */
    listFlagPage(scope: TenantScope, limit: number) {
      return flagsTable.findMany(scope, undefined, {
        limit,
        orderBy: [desc(flags.createdAt), desc(flags.id)],
      });
    },

    listExpiredFlagPage: makeListExpiredFlagPage(flagsTable),

    /**
     * App-scoped Flag fetch by a set of IDs, for callers that already hold a
     * bounded set of `flag_id`s and only need to resolve them to keys and names.
     * Reading the App's whole Flag catalog to build that lookup makes the caller's
     * cost scale with the App instead of with its own bound.
     *
     * Batched because D1 caps bound parameters per statement; see `idBatches`.
     */
    async listFlagsByIds(scope: TenantScope, ids: readonly string[]) {
      if (ids.length === 0) return [] as (typeof flags.$inferSelect)[];
      const pages = await Promise.all(
        idBatches(ids).map((batch) => flagsTable.findMany(scope, inArray(flags.id, [...batch]))),
      );
      return pages.flat();
    },

    /**
     * App-scoped Segment fetch by a set of IDs (e.g. for a draft Run snapshot).
     *
     * Batched because D1 caps bound parameters per statement; see `idBatches`.
     * The ids come from `experiment.draft_segment_ids`, written from the request
     * body against a schema with no length cap, so this set is caller-controlled
     * and unbounded: unbatched, a draft carrying 100+ Segments made Start fail
     * with `too many SQL variables` rather than start the Run.
     */
    async listSegmentsByIds(scope: TenantScope, ids: readonly string[]) {
      if (ids.length === 0) return [] as (typeof segments.$inferSelect)[];
      const pages = await Promise.all(
        idBatches(ids).map((batch) => segmentsTable.findMany(scope, inArray(segments.id, batch))),
      );
      return pages.flat();
    },

    getSegment(scope: TenantScope, segmentId: string) {
      return segmentsTable.findOne(scope, eq(segments.id, segmentId));
    },

    listTargetingRulesBySegment(scope: TenantScope, segmentId: string) {
      assertMintedScope(scope);
      return db
        .select()
        .from(targetingRules)
        .where(and(eq(targetingRules.appId, scope.appId), eq(targetingRules.segmentId, segmentId)));
    },

    listTargetingRuleEnvironmentReferences(scope: TenantScope) {
      assertMintedScope(scope);
      return db
        .select({
          segmentId: targetingRules.segmentId,
          environmentId: targetingRules.environmentId,
        })
        .from(targetingRules)
        .where(and(eq(targetingRules.appId, scope.appId), isNotNull(targetingRules.segmentId)))
        .groupBy(targetingRules.segmentId, targetingRules.environmentId)
        .orderBy(asc(targetingRules.segmentId), asc(targetingRules.environmentId));
    },

    updateSegment: makeUpdateSegment(db, segmentsTable),

    removeSegment(scope: TenantScope, segmentId: string): Promise<number> {
      return segmentsTable.remove(scope, eq(segments.id, segmentId));
    },
  };
}

function makeUpdateSegment(db: Db, segmentsTable: ReturnType<typeof scopedTable<typeof segments>>) {
  return async function updateSegment(
    scope: TenantScope,
    segmentId: string,
    patch: Partial<
      Pick<typeof segments.$inferInsert, "name" | "description" | "conditions" | "updatedAt">
    >,
    approval?: ApprovalCommit,
  ): Promise<typeof segments.$inferSelect | null> {
    assertMintedScope(scope);
    if (approval) {
      const rows = await db.writeConfig(
        appScope(scope.appId),
        db
          .update(segments)
          .set(patch)
          .where(
            and(
              eq(segments.appId, scope.appId),
              eq(segments.id, segmentId),
              approvalPendingCondition(db, scope, approval),
            ),
          )
          .returning({ id: segments.id }),
      );
      if (rows.length !== 1) return null;
      return segmentsTable.findOne(scope, eq(segments.id, segmentId));
    }
    return segmentsTable
      .update(scope, patch, eq(segments.id, segmentId))
      .then((rows) => rows[0] ?? null);
  };
}

function makeListSegments(table: ReturnType<typeof scopedTable<typeof segments>>) {
  return (scope: TenantScope, options?: ReadOptions) =>
    table.findMany(scope, undefined, {
      ...options,
      orderBy: options?.orderBy ?? [desc(segments.createdAt), desc(segments.id)],
    });
}
