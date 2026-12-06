import { and, eq, gt, isNull, or, sql } from "drizzle-orm";
import {
  environmentSnapshotPublications,
  environments,
  flagConfigs,
  flags,
  variants,
} from "../schema/index";
import type { Db } from "./client";
import { appScope, assertMintedScope, type TenantScope } from "./scope";
import type { ScopedTable } from "./scoped-table";

type InitialVariant = Omit<typeof variants.$inferInsert, "flagId">;

export interface FlagPublicationPreflight {
  environmentIds: readonly string[];
  resetId: string | null;
  until: number;
}

/** The Flag, catalog, and Environment capacity checks share one D1 transaction. */
async function insertFlagWithInitialState(
  db: Db,
  scope: TenantScope,
  flag: typeof flags.$inferInsert,
  catalog: readonly InitialVariant[],
  preflight?: FlagPublicationPreflight,
) {
  assertMintedScope(scope);
  if (flag.appId !== scope.appId || !flag.defaultVariantId) {
    throw new Error("createFlag: invalid scope or missing Default Variant");
  }
  const catalogWrites = Array.from({ length: Math.ceil(catalog.length / 16) }, (_, index) =>
    db
      .insert(variants)
      .values(
        catalog
          .slice(index * 16, (index + 1) * 16)
          .map((variant) => ({ ...variant, flagId: flag.id })),
      ),
  );
  // The last statement rolls back the entire batch if a writer began publishing
  // after preflight. A writer that bootstraps after commit reads the new version.
  const armed = preflight
    ? sql`
    (SELECT reset_id FROM run_start_resets WHERE app_id = e.app_id) IS ${preflight.resetId}
    AND NOT EXISTS (SELECT 1 FROM run_start_resets WHERE app_id = e.app_id AND blocked = 1)
    AND (
      NOT EXISTS (SELECT 1 FROM environment_snapshot_totals WHERE environment_id = e.id AND publication_started = 1)
      OR (unixepoch('subsec') * 1000 + 1000 < ${preflight.until}
        AND e.id IN (SELECT value FROM json_each(${JSON.stringify(preflight.environmentIds)})))
    )`
    : sql`1`;
  const configs = db.insert(flagConfigs).select(
    db
      .select({
        id: sql<string>`'flag_config_' || lower(hex(randomblob(12)))`.as("id"),
        appId: environments.appId,
        environmentId: environments.id,
        flagId: sql<string>`${flag.id}`.as("flag_id"),
        enabled: sql<boolean>`0`.as("enabled"),
        availableVariantNames: sql<string>`'[]'`.as("available_variant_names"),
        defaultVariantId: sql<string>`${flag.defaultVariantId}`.as("default_variant_id"),
        rollout: sql<null>`NULL`.as("rollout"),
        createdAt: sql<string>`${flag.createdAt}`.as("created_at"),
        updatedAt: sql<string>`${flag.updatedAt}`.as("updated_at"),
        updatedBy: sql<null>`NULL`.as("updated_by"),
        updatedVia: sql<null>`NULL`.as("updated_via"),
        version: sql<number>`1`.as("version"),
      })
      .from(environments)
      .where(
        and(
          eq(environments.appId, scope.appId),
          or(isNull(environments.expiresAt), gt(environments.expiresAt, flag.createdAt)),
        ),
      ),
  );
  const [inserted] = await db.batchConfigWrites(appScope(scope.appId), [
    db.insert(flags).values(flag).returning(),
    ...catalogWrites,
    configs,
    db
      .insert(environmentSnapshotPublications)
      .select(sql`
        SELECT e.app_id, e.id, e.id, 'environment', CASE WHEN ${armed} THEN e.config_version END, unixepoch()
        FROM environments e
        WHERE e.app_id = ${scope.appId} AND (e.expires_at IS NULL OR e.expires_at > ${flag.createdAt})
      `)
      .onConflictDoUpdate({
        target: [
          environmentSnapshotPublications.appId,
          environmentSnapshotPublications.environmentId,
          environmentSnapshotPublications.kind,
          environmentSnapshotPublications.targetId,
        ],
        set: { version: sql`excluded.version`, dueAt: sql`min(due_at, excluded.due_at)` },
      }),
  ]);
  const created = inserted[0];
  if (!created) throw new Error("createFlag: initial state returned no Flag");
  return created;
}

export function makeCreateFlag(db: Db, flagsTable: ScopedTable<typeof flags>) {
  /**
   * Insert a Flag, reporting expected create collisions rather than throwing.
   *
   * The `flags_app_key_unique` index is what actually enforces uniqueness; the
   * caller's preceding `getFlagByKey` only buys a clean field error on the
   * common path. Between that read and this write, a concurrent create can take
   * the key — here the loser's INSERT violates the index and comes back as
   * `key_conflict`, so the race ends in a refused write, not a duplicate.
   */
  return async function createFlag(
    scope: TenantScope,
    values: typeof flags.$inferInsert,
    catalog?: readonly InitialVariant[],
    preflight?: FlagPublicationPreflight,
  ): Promise<CreateFlagResult> {
    try {
      const flag = catalog
        ? await insertFlagWithInitialState(db, scope, values, catalog, preflight)
        : await flagsTable.insert(scope, values);
      return { ok: true, flag };
    } catch (error) {
      const reason = flagCreateConflict(error, preflight !== undefined);
      if (reason === null) throw error;
      return { ok: false, reason };
    }
  };
}

export type CreateFlagResult =
  | { ok: true; flag: typeof flags.$inferSelect }
  | { ok: false; reason: "key_conflict" | "idempotency_conflict" | "publication_changed" };

function flagCreateConflict(
  error: unknown,
  withPreflight: boolean,
): Extract<CreateFlagResult, { ok: false }>["reason"] | null {
  if (withPreflight && hasConstraintMessage(error, FLAG_PUBLICATION_REFUSAL))
    return "publication_changed";
  if (hasConstraintMessage(error, FLAG_CREATE_IDEMPOTENCY_UNIQUE_MESSAGE))
    return "idempotency_conflict";
  if (hasConstraintMessage(error, FLAG_KEY_UNIQUE_MESSAGE)) return "key_conflict";
  return null;
}

/**
 * SQLite reports a composite unique-index violation by COLUMN LIST, not by index
 * name, so matching `flags_app_key_unique` would never fire. Matching the whole
 * constraint string also keeps this from swallowing a different fault on the same
 * columns (a `NOT NULL constraint failed: flags.key` names that column too, and
 * answering a broken write with "choose another key" is advice that can never
 * succeed). Every other error still throws.
 */
const FLAG_KEY_UNIQUE_VIOLATION = "UNIQUE constraint failed: flags.app_id, flags.key";
const FLAG_CREATE_IDEMPOTENCY_UNIQUE_VIOLATION =
  "UNIQUE constraint failed: flags.app_id, flags.created_by, flags.create_idempotency_key";

const FLAG_PUBLICATION_REFUSAL =
  /^(D1_ERROR: )?NOT NULL constraint failed: environment_snapshot_publications\.version: SQLITE_CONSTRAINT \(extended: SQLITE_CONSTRAINT_NOTNULL\)$/;

/** SQLite's extended result code for the same failure, which no column list can spell. */
const SQLITE_UNIQUE_CODE = "SQLITE_CONSTRAINT_UNIQUE";

/**
 * D1's collision message in full, anchored end to end.
 *
 * The `D1_ERROR: ` prefix is optional so the match still holds if the seam ever
 * throws D1's error unwrapped.
 */
const FLAG_KEY_UNIQUE_MESSAGE = uniqueViolationMessage(FLAG_KEY_UNIQUE_VIOLATION);
const FLAG_CREATE_IDEMPOTENCY_UNIQUE_MESSAGE = uniqueViolationMessage(
  FLAG_CREATE_IDEMPOTENCY_UNIQUE_VIOLATION,
);

function uniqueViolationMessage(violation: string): RegExp {
  return new RegExp(
    `^(D1_ERROR: )?${violation.replaceAll(".", "\\.")}: SQLITE_CONSTRAINT \\(extended: ${SQLITE_UNIQUE_CODE}\\)$`,
  );
}

/**
 * Classify a write failure WITHOUT ever reading a message that embeds the bound
 * parameters, and only when the message is D1's collision text *in its entirety*.
 *
 * D1 exposes no structured code on the thrown Error — the extended result code
 * only ever appears in prose — so this has to match text. That makes WHICH text
 * it reads the whole security property. Drizzle's top-level `DrizzleQueryError`
 * message carries the SQL *and its parameters*, so a Flag `key`, `name` or
 * `description` containing the constraint string would classify ANY insert
 * failure as a collision: a lost connection would come back as "flag key already
 * exists", telling an operator to pick a different key when the key was free and
 * nothing was written. A disguised default with an impossible remedy (ADR-0036),
 * and worse than the 500 it replaces, because the 500 was at least honest.
 *
 * Skipping every layer that carries bound parameters is necessary but NOT
 * sufficient, and the earlier "what is left is D1's own text, which no caller can
 * author" was simply false. D1 emits a *parameter-free* `D1_TYPE_ERROR` at bind
 * time that echoes the offending value verbatim:
 *
 *   D1_TYPE_ERROR: Type 'object' not supported for value '<the caller's value>'
 *
 * so a caller who spells the collision text — extended result code and all —
 * inside a non-string field reaches a layer the parameter skip happily yields.
 * Substring matching therefore reopens the exact hole it was meant to close.
 *
 * Anchoring kills the class rather than that one instance: every echo vector
 * arrives wrapped in a prefix and a trailing quote, so it can never equal D1's
 * message end to end. The parameter skip stays as defence in depth.
 */
function hasConstraintMessage(error: unknown, pattern: RegExp): boolean {
  for (const message of messagesNotCarryingParameters(error)) {
    if (pattern.test(message)) return true;
  }
  return false;
}

/** The `cause` chain, minus every layer that stringifies the caller's values. */
function* messagesNotCarryingParameters(error: unknown): Generator<string> {
  let current: unknown = error;
  for (let depth = 0; current && depth < 8; depth += 1) {
    if (!embedsBoundParameters(current)) {
      yield current instanceof Error ? current.message : String(current);
    }
    current = current instanceof Error ? current.cause : undefined;
  }
}

/** A query error, which stringifies the caller's values into its own message. */
function embedsBoundParameters(error: unknown): boolean {
  return typeof error === "object" && error !== null && "params" in error;
}
