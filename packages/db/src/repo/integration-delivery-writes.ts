import { sql } from "drizzle-orm";
import type { BatchItem, BatchResponse } from "drizzle-orm/batch";
import type { DrizzleDb } from "./client";
import { assertMintedScope, type EnvScope, envScope, type TenantScope } from "./scope";

export type OnDeliveryWork = (scopes: readonly EnvScope[]) => void;

type ConfigBatch = readonly [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]];

interface VersionRow {
  environmentId: string;
  version: number;
}

// The two scope branches let D1 look up a single Environment by ID or use the App index for fanout.
const VERSION_READ = `, scoped_environments AS (
  SELECT environment.id, environment.app_id, environment.config_version, delivery_scope.pending_only
  FROM delivery_scope CROSS JOIN environments environment
  WHERE environment.app_id = delivery_scope.app_id AND environment.id = delivery_scope.env_id
  UNION ALL
  SELECT environment.id, environment.app_id, environment.config_version, delivery_scope.pending_only
  FROM delivery_scope CROSS JOIN environments environment
  WHERE delivery_scope.env_id IS NULL AND environment.app_id = delivery_scope.app_id
)
SELECT environment.id AS environmentId,
  CASE WHEN environment.pending_only THEN max(
    coalesce((SELECT max((SELECT delivery.environment_version
      FROM config_webhook_deliveries delivery INDEXED BY config_webhook_delivery_outstanding_idx
      WHERE delivery.installation_id = installation.installation_id
        AND delivery.state IN ('pending', 'leased') AND delivery.state = 'pending'
        AND delivery.environment_version <= environment.config_version
      ORDER BY delivery.environment_version DESC LIMIT 1))
      FROM convex_installations installation
      WHERE installation.app_id = environment.app_id
        AND installation.environment_id = environment.id AND installation.status = 'active'), 0),
    coalesce((SELECT max((SELECT delivery.environment_version
      FROM cloudflare_config_deliveries delivery INDEXED BY cloudflare_config_delivery_outstanding_idx
      WHERE delivery.installation_id = installation.installation_id
        AND delivery.state IN ('pending', 'leased') AND delivery.state = 'pending'
        AND delivery.environment_version <= environment.config_version
      ORDER BY delivery.environment_version DESC LIMIT 1))
      FROM cloudflare_installations installation
      WHERE installation.app_id = environment.app_id
        AND installation.environment_id = environment.id AND installation.status = 'active'), 0)
  ) ELSE environment.config_version END AS version
FROM scoped_environments environment`;

/** Compare pre-write Environment versions and post-write outbox versions in the same D1 batch.
 * A concurrent commit or previously outstanding row cannot cause a wake. */
export function integrationDeliveryWrites(db: DrizzleDb, onDeliveryWork?: OnDeliveryWork) {
  const batchConfigWrites = async <T extends ConfigBatch>(
    scope: TenantScope,
    statements: T,
  ): Promise<BatchResponse<T>> => {
    if (!onDeliveryWork) return db.batch(statements);
    const environmentId = scopedEnvironmentId(scope);
    const readVersions = (pendingOnly: number) =>
      db
        .select({
          environmentId: sql<string>`delivery_versions.environmentId`,
          version: sql<number>`delivery_versions.version`,
        })
        .from(sql`(WITH delivery_scope(app_id, env_id, pending_only) AS
        (VALUES (${scope.appId}, ${environmentId}, ${pendingOnly})) ${sql.raw(VERSION_READ)}) delivery_versions`);
    const [before, ...results] = await db.batch([readVersions(0), ...statements, readVersions(1)]);
    reportDeliveryWork(scope, before, results.pop() as VersionRow[] | undefined, onDeliveryWork);
    return results as BatchResponse<T>;
  };

  return {
    batchConfigWrites,
    async writeConfig<T extends BatchItem<"sqlite"> & PromiseLike<unknown>>(
      scope: TenantScope,
      statement: T,
    ): Promise<T["_"]["result"]> {
      if (!onDeliveryWork) return await statement;
      const [result] = await batchConfigWrites(scope, [statement]);
      return result;
    },

    async batchConfigStatements<T = unknown>(
      scope: TenantScope,
      statements: D1PreparedStatement[],
    ) {
      if (!onDeliveryWork) return db.$client.batch<T>(statements);
      const environmentId = scopedEnvironmentId(scope);
      const query = db.$client.prepare(
        `WITH delivery_scope(app_id, env_id, pending_only) AS (VALUES (?, ?, ?)) ${VERSION_READ}`,
      );
      const [before, ...results] = await db.$client.batch<T | VersionRow>([
        query.bind(scope.appId, environmentId, 0),
        ...statements,
        query.bind(scope.appId, environmentId, 1),
      ]);
      reportDeliveryWork(
        scope,
        before?.results as VersionRow[] | undefined,
        results.pop()?.results as VersionRow[] | undefined,
        onDeliveryWork,
      );
      return results as D1Result<T>[];
    },
  };
}

function scopedEnvironmentId(scope: TenantScope) {
  assertMintedScope(scope);
  return "environmentId" in scope ? scope.environmentId : null;
}

function reportDeliveryWork(
  scope: TenantScope,
  before: VersionRow[] | undefined,
  after: VersionRow[] | undefined,
  onDeliveryWork: OnDeliveryWork,
): void {
  if (!before || !after) throw new Error("Integration delivery write: missing D1 batch result");
  const versions = new Map(before.map((row) => [row.environmentId, row.version]));
  const scopes = after
    .filter((row) => row.version > (versions.get(row.environmentId) ?? 0))
    .map((row) => envScope(scope.appId, row.environmentId));
  if (scopes.length) onDeliveryWork(scopes);
}
