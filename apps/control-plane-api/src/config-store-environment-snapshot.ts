import type { DeltaNudge, VersionedDeltaNudge } from "@splitch/contracts";
import { envScope, type Repository } from "@splitch/db";
import { serializeFault } from "@splitch/observability/worker";
import { publishPendingActivation } from "./config-store-activation-publication";
import {
  type EnvironmentSnapshotScope,
  versionedEnvironmentNudge,
} from "./config-store-environment-snapshot-rpc";
import {
  clearStoredSnapshot,
  EnvironmentSnapshotPublicationTooLargeError,
  readSnapshotBytes,
  retireExpiredSnapshotKeys,
  type StoredSnapshot,
  storedSnapshotKey,
  storeSnapshotRevision,
} from "./config-store-snapshot-payload";
import { buildEnvironmentSnapshot, readSourceVersion } from "./config-store-snapshot-source";

const RETRY_MS = 1_000;
const PUBLICATION_PROBE_KEY = "environment-snapshot-publication-probe";

/** Invoked under the Config Store's mutation queue, including RPCs and alarm work. */
export class EnvironmentSnapshots {
  private readonly sql: SqlStorage;
  private lastRepair: { version: number; at: number } | undefined;
  private lastVersionCheck = -Infinity;

  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly kv: Pick<KVNamespace, "get" | "put" | "delete">,
    private readonly repo: Repository,
    private readonly announce: (nudge: VersionedDeltaNudge) => void,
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

  async version(scope: EnvironmentSnapshotScope, probe = false): Promise<number> {
    this.assertUnfenced();
    const current = this.current(scope);
    if (!current?.published || this.pending()) return this.recover(scope);
    if (probe || Date.now() - this.lastVersionCheck >= RETRY_MS) {
      if ((await readSourceVersion(this.repo, scope)) !== current.version)
        return this.recover(scope);
      this.lastVersionCheck = Date.now();
    }
    return current.version;
  }

  async recover(scope: EnvironmentSnapshotScope): Promise<number> {
    if (await this.waitingToRetry())
      throw new Error("config-store: Environment snapshot recovery is waiting to retry");
    return this.publish(scope);
  }

  private async waitingToRetry(): Promise<boolean> {
    const retry = this.sql
      .exec<{ retry_at: number }>("SELECT retry_at FROM environment_snapshot_retry")
      .toArray()[0];
    if (!retry || retry.retry_at <= Date.now()) return false;
    await this.schedule(retry.retry_at);
    return true;
  }

  async publish(scope: EnvironmentSnapshotScope, nudge?: DeltaNudge): Promise<number> {
    await this.invalidate(scope);
    try {
      const version = await this.publishRevision(scope);
      // A restart can repeat the nudge after the immutable bytes are written.
      this.announce(versionedEnvironmentNudge(scope, version, nudge));
      // D1 retains unacknowledged work for the minute sweep after a successful nudge.
      try {
        await this.repo.environmentSnapshotPublications.acknowledge(
          envScope(scope.appId, scope.environmentId),
          version,
        );
      } catch (cause) {
        console.warn("environment_snapshot_acknowledgement_deferred", {
          ...scope,
          version,
          fault: serializeFault(cause),
        });
      }
      this.sql.exec("DELETE FROM environment_snapshot_pending");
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

  async publishAfterWrite(scope: EnvironmentSnapshotScope, nudge: DeltaNudge): Promise<void> {
    try {
      await this.publish(scope, nudge);
    } catch (cause) {
      if (!(cause instanceof EnvironmentSnapshotPublicationTooLargeError)) throw cause;
      // A committed reduction can still be over the limit; keep recovery armed and emit a trace.
      console.warn("environment_snapshot_publication_too_large", scope, serializeFault(cause));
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
    const environment = envScope(scope.appId, scope.environmentId);
    await publishPendingActivation(this.repo, this.kv, environment);
    if (!stored.published) await this.publishStored(stored);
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
    const probe = await this.scheduleArmedProbe();
    try {
      const pending = this.pending();
      const current = this.current();
      if (await this.waitingToRetry()) return;
      if (pending) await this.recover(pending);
      else if (current && !current.published)
        await this.recover({ appId: current.app_id, environmentId: current.environment_id });
      else if (current && probe) await this.version(probe, true);
    } finally {
      await retireExpiredSnapshotKeys(this.sql, this.kv, (at) => this.schedule(at));
    }
  }

  private async scheduleArmedProbe(): Promise<EnvironmentSnapshotScope | undefined> {
    const probe = await this.storage.get<EnvironmentSnapshotScope & { until: number }>(
      PUBLICATION_PROBE_KEY,
    );
    if (!probe) return;
    if (probe.until <= Date.now()) {
      await this.storage.delete(PUBLICATION_PROBE_KEY);
      return probe;
    }
    await this.schedule(Date.now() + RETRY_MS);
    return probe;
  }

  async armPublicationProbe(scope: EnvironmentSnapshotScope, until: number): Promise<void> {
    const prior = await this.storage.get<{ until: number }>(PUBLICATION_PROBE_KEY);
    await this.schedule(Date.now() + RETRY_MS);
    if (!prior || prior.until < until)
      await this.storage.put(PUBLICATION_PROBE_KEY, { ...scope, until });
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
    await this.storage.delete(PUBLICATION_PROBE_KEY);
    clearStoredSnapshot(this.storage);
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

  private async publishStored(current: StoredSnapshot): Promise<void> {
    await this.schedule(Date.now() + RETRY_MS);
    await this.kv.put(storedSnapshotKey(current), readSnapshotBytes(this.sql, current));
    this.sql.exec("UPDATE environment_snapshot SET published = 1");
  }

  private async schedule(at: number): Promise<void> {
    const alarm = await this.storage.getAlarm();
    if (alarm === null || alarm > at) await this.storage.setAlarm(at);
  }
}
