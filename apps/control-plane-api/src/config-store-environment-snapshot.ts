import { appScope, envScope, type Repository } from "@splitch/db";
import { serializeFault } from "@splitch/observability/worker";
import type { EnvironmentSnapshotScope } from "./config-store-environment-snapshot-rpc";
import {
  type StoredSnapshot,
  readSnapshotBytes,
  storedSnapshotKey,
  storeSnapshotRevision,
} from "./config-store-snapshot-payload";
import { buildEvaluationEnvironmentSnapshot } from "./integration-snapshot";

const RETRY_MS = 1_000;

async function buildEnvironmentSnapshot(
  repo: Repository,
  input: EnvironmentSnapshotScope,
  version: number,
) {
  const scope = envScope(input.appId, input.environmentId);
  for (let attempt = 0; attempt < 3; attempt++) {
    const snapshot = await buildEvaluationEnvironmentSnapshot(repo, scope, version);
    const observed = await readSourceVersion(repo, input);
    if (observed === version) return snapshot;
    version = observed;
  }
  throw new Error("config-store: Environment changed while building its snapshot");
}

async function readSourceVersion(repo: Repository, scope: EnvironmentSnapshotScope) {
  const environment = await repo.identity.getEnvironment(
    appScope(scope.appId),
    scope.environmentId,
  );
  if (
    !environment ||
    (environment.expiresAt !== null && !(Date.parse(environment.expiresAt) > Date.now()))
  )
    throw new Error("config-store: Environment is unavailable");
  return environment.configVersion;
}

/** Invoked under the Config Store's mutation queue, including RPCs and alarm work. */
export class EnvironmentSnapshots {
  private readonly sql: SqlStorage;
  private lastRepair: { version: number; at: number } | undefined;
  private lastVersionCheck = -Infinity;

  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly kv: KVNamespace,
    private readonly repo: Repository,
    private readonly announceRecovery: (scope: EnvironmentSnapshotScope, version: number) => void,
    private readonly retireSubscriptions: () => void,
  ) {
    this.sql = storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS environment_snapshot (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      app_id TEXT NOT NULL, environment_id TEXT NOT NULL,
      version INTEGER NOT NULL, published INTEGER NOT NULL, size INTEGER NOT NULL
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS environment_snapshot_chunk (
      ordinal INTEGER PRIMARY KEY, payload BLOB NOT NULL
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS environment_snapshot_retirement (
      key TEXT PRIMARY KEY, retire_at INTEGER NOT NULL
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS environment_snapshot_retry (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), attempts INTEGER NOT NULL, retry_at INTEGER NOT NULL
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS environment_snapshot_pending (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      app_id TEXT NOT NULL, environment_id TEXT NOT NULL
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS environment_snapshot_fence (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      reset_id TEXT, blocked INTEGER NOT NULL, retired_version INTEGER
    )`);
  }

  async version(scope: EnvironmentSnapshotScope): Promise<number> {
    this.assertUnfenced();
    const current = this.current(scope);
    if (!current?.published || this.pending()) return this.recover(scope);
    if (Date.now() - this.lastVersionCheck >= RETRY_MS) {
      if ((await readSourceVersion(this.repo, scope)) !== current.version)
        return this.recover(scope);
      this.lastVersionCheck = Date.now();
    }
    return current.version;
  }

  private async recover(scope: EnvironmentSnapshotScope): Promise<number> {
    if (await this.waitingToRetry())
      throw new Error("config-store: Environment snapshot recovery is waiting to retry");
    const previous = this.current(scope);
    const version = await this.publish(scope);
    if (!previous?.published || previous.version !== version) this.announceRecovery(scope, version);
    return version;
  }

  private async waitingToRetry(): Promise<boolean> {
    const retry = this.sql
      .exec<{ retry_at: number }>("SELECT retry_at FROM environment_snapshot_retry")
      .toArray()[0];
    if (!retry || retry.retry_at <= Date.now()) return false;
    await this.schedule(retry.retry_at);
    return true;
  }

  async publish(scope: EnvironmentSnapshotScope): Promise<number> {
    await this.invalidate(scope);
    try {
      const version = await this.publishRevision(scope);
      this.sql.exec("DELETE FROM environment_snapshot_retry");
      return version;
    } catch (cause) {
      const prior = this.sql
        .exec<{ attempts: number }>("SELECT attempts FROM environment_snapshot_retry")
        .toArray()[0];
      const attempts = Math.min((prior?.attempts ?? 0) + 1, 7);
      const due = Date.now() + Math.min(60_000, RETRY_MS * 2 ** (attempts - 1));
      this.sql.exec(
        "INSERT OR REPLACE INTO environment_snapshot_retry VALUES (1, ?, ?)",
        attempts,
        due,
      );
      await this.schedule(due);
      if (!prior) this.retireSubscriptions();
      throw cause;
    }
  }

  async discardUnchanged(scope: EnvironmentSnapshotScope): Promise<void> {
    const current = this.current(scope);
    if (!this.pending() || !current?.published) return;
    if ((await readSourceVersion(this.repo, scope)) !== current.version) return;
    this.sql.exec("DELETE FROM environment_snapshot_pending");
    this.sql.exec("DELETE FROM environment_snapshot_retry");
  }

  private async publishRevision(scope: EnvironmentSnapshotScope): Promise<number> {
    const current = this.current(scope);
    const sourceVersion = await readSourceVersion(this.repo, scope);
    if (current?.version !== sourceVersion) {
      const snapshot = await buildEnvironmentSnapshot(this.repo, scope, sourceVersion);
      if (current && snapshot.environmentVersion < current.version)
        throw new Error("config-store: Environment version regressed");
      if (current?.version !== snapshot.environmentVersion)
        storeSnapshotRevision(this.storage, scope, current, snapshot);
    }
    const stored = this.current(scope);
    if (!stored) throw new Error("config-store: missing stored Environment snapshot");
    if (!stored.published) await this.publishStored(stored);
    this.sql.exec("DELETE FROM environment_snapshot_pending");
    this.lastVersionCheck = Date.now();
    return stored.version;
  }

  async invalidate(scope: EnvironmentSnapshotScope): Promise<void> {
    this.assertUnfenced();
    const current = this.current(scope);
    if (this.pending()) return;
    if (!current)
      await this.repo.environmentSnapshotDeletions.trackPublication(
        envScope(scope.appId, scope.environmentId),
        this.fence()?.retired_version ?? -1,
      );
    await this.schedule(Date.now() + RETRY_MS);
    this.sql.exec(
      "INSERT OR REPLACE INTO environment_snapshot_pending VALUES (1, ?, ?)",
      scope.appId,
      scope.environmentId,
    );
  }

  async read(scope: EnvironmentSnapshotScope, version: number): Promise<ArrayBuffer | null> {
    if (this.fence()?.blocked) return null;
    const current = this.current(scope);
    if (!current?.published || current.version !== version || this.pending()) return null;
    const bytes = readSnapshotBytes(this.sql, current);
    if (this.lastRepair?.version !== version || Date.now() - this.lastRepair.at >= 1_000) {
      this.lastRepair = { version, at: Date.now() };
      try {
        await this.kv.put(storedSnapshotKey(current), bytes);
      } catch (cause) {
        // The durable copy is authoritative. A later miss can retry the rate-limited KV write.
        console.warn("environment_snapshot_kv_repair_failed", {
          fault: serializeFault(cause),
        });
      }
    }
    return bytes;
  }

  async maintain(): Promise<void> {
    if (this.fence()?.blocked) return;
    try {
      const pending = this.pending();
      const current = this.current();
      if (await this.waitingToRetry()) return;
      if (pending) await this.recover(pending);
      else if (current && !current.published)
        await this.recover({ appId: current.app_id, environmentId: current.environment_id });
    } finally {
      await this.retireExpiredKeys();
    }
  }

  private async retireExpiredKeys(): Promise<void> {
    for (const { key } of this.sql.exec<{ key: string }>(
      "SELECT key FROM environment_snapshot_retirement WHERE retire_at <= ? ORDER BY retire_at LIMIT 100",
      Date.now(),
    )) {
      await this.kv.delete(key);
      this.sql.exec("DELETE FROM environment_snapshot_retirement WHERE key = ?", key);
    }
    const next = this.sql
      .exec<{ at: number | null }>(
        "SELECT MIN(retire_at) AS at FROM environment_snapshot_retirement",
      )
      .one().at;
    if (next !== null) await this.schedule(Math.max(next, Date.now() + 1_000));
  }

  async teardown(): Promise<boolean> {
    const retired = this.current()?.version ?? this.fence()?.retired_version ?? null;
    this.sql.exec(
      "INSERT OR REPLACE INTO environment_snapshot_fence VALUES (1, NULL, 1, ?)",
      retired,
    );
    const purged = await this.purgePayload();
    if (purged) this.sql.exec("UPDATE environment_snapshot_fence SET blocked = 0");
    return purged;
  }

  private async purgePayload(): Promise<boolean> {
    const current = this.current();
    // The durable fence blocks reads and publication while deletion is retried.
    // Acknowledge each retired key after its delete to bound work on each retry.
    for (const { key } of this.sql.exec<{ key: string }>(
      "SELECT key FROM environment_snapshot_retirement LIMIT 100",
    )) {
      await this.kv.delete(key);
      this.sql.exec("DELETE FROM environment_snapshot_retirement WHERE key = ?", key);
    }
    if (this.sql.exec("SELECT key FROM environment_snapshot_retirement LIMIT 1").toArray().length)
      return false;
    if (current) await this.kv.delete(storedSnapshotKey(current));
    this.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM environment_snapshot");
      this.sql.exec("DELETE FROM environment_snapshot_retry");
      this.sql.exec("DELETE FROM environment_snapshot_chunk");
      this.sql.exec("DELETE FROM environment_snapshot_pending");
    });
    this.lastRepair = undefined;
    this.lastVersionCheck = -Infinity;
    return true;
  }

  async purgeForIdentityReset(resetId: string): Promise<void> {
    const prior = this.fence();
    if (prior?.reset_id === resetId && !prior.blocked) return;
    if (prior?.blocked && prior.reset_id !== resetId) {
      throw new Error("config-store: another App identity reset already fences this Environment");
    }
    this.sql.exec(
      "INSERT OR REPLACE INTO environment_snapshot_fence VALUES (1, ?, 1, NULL)",
      resetId,
    );
    if (!(await this.purgePayload()))
      throw new Error("config-store: more Environment snapshots remain to purge");
  }

  releaseAfterIdentityReset(resetId: string): void {
    const prior = this.fence();
    if (prior?.reset_id !== resetId || !prior.blocked) return;
    if (this.current() || this.pending())
      throw new Error("config-store: Environment snapshot purge is incomplete");
    this.sql.exec("UPDATE environment_snapshot_fence SET blocked = 0 WHERE reset_id = ?", resetId);
  }

  private fence() {
    return this.sql
      .exec<{ reset_id: string | null; blocked: number; retired_version: number | null }>(
        "SELECT reset_id, blocked, retired_version FROM environment_snapshot_fence",
      )
      .toArray()[0];
  }

  private assertUnfenced(): void {
    if (this.fence()?.blocked) throw new Error("config-store: Environment snapshot is fenced");
  }

  private current(scope?: EnvironmentSnapshotScope): StoredSnapshot | undefined {
    const current = this.sql
      .exec<StoredSnapshot>("SELECT * FROM environment_snapshot")
      .toArray()[0];
    if (
      scope &&
      current &&
      (current.app_id !== scope.appId || current.environment_id !== scope.environmentId)
    )
      throw new Error("config-store: Environment snapshot scope mismatch");
    return current;
  }

  private pending(): EnvironmentSnapshotScope | undefined {
    return this.sql
      .exec<{ appId: string; environmentId: string }>(
        "SELECT app_id AS appId, environment_id AS environmentId FROM environment_snapshot_pending",
      )
      .toArray()[0];
  }

  private async publishStored(current: StoredSnapshot | undefined): Promise<void> {
    if (!current) throw new Error("config-store: missing stored Environment snapshot");
    await this.schedule(Date.now() + RETRY_MS);
    await this.kv.put(storedSnapshotKey(current), readSnapshotBytes(this.sql, current));
    this.sql.exec("UPDATE environment_snapshot SET published = 1");
  }

  private async schedule(at: number): Promise<void> {
    const alarm = await this.storage.getAlarm();
    if (alarm === null || alarm > at) await this.storage.setAlarm(at);
  }
}
