import {
  configSnapshotKey,
  type EnvironmentConfigSnapshot,
  MAX_CONFIG_SNAPSHOT_BYTES,
} from "@splitch/contracts";
import { appScope, envScope, type Repository } from "@splitch/db";
import { serializeFault } from "@splitch/observability/worker";
import { SNAPSHOT_SIZE_MESSAGE } from "./config-store-snapshot-size";
import { buildEvaluationEnvironmentSnapshot } from "./integration-snapshot";

const CHUNK_BYTES = 1024 * 1024;
const RETENTION_MS = 60 * 60_000;
const RETRY_MS = 1_000;

export interface EnvironmentSnapshotScope {
  appId: string;
  environmentId: string;
}

export interface EnvironmentSnapshotRpc {
  readEnvironmentVersion(input: EnvironmentSnapshotScope): Promise<number>;
  readEnvironmentSnapshot(
    input: EnvironmentSnapshotScope & { version: number },
  ): Promise<ArrayBuffer | null>;
  purgeDeletedEnvironmentSnapshot(scope: EnvironmentSnapshotScope): Promise<boolean>;
  purgeEnvironmentSnapshotForIdentityReset(
    scope: EnvironmentSnapshotScope & { resetId: string },
  ): Promise<void>;
  releaseEnvironmentSnapshotAfterIdentityReset(
    scope: EnvironmentSnapshotScope & { resetId: string },
  ): Promise<void>;
}

interface StoredSnapshot extends Record<string, SqlStorageValue> {
  app_id: string;
  environment_id: string;
  version: number;
  published: number;
  size: number;
}

function encodeEnvironmentSnapshot(snapshot: EnvironmentConfigSnapshot): Uint8Array<ArrayBuffer> {
  const bytes = new TextEncoder().encode(JSON.stringify(snapshot));
  if (bytes.byteLength > MAX_CONFIG_SNAPSHOT_BYTES) throw new Error(SNAPSHOT_SIZE_MESSAGE);
  return bytes;
}

async function buildEnvironmentSnapshot(repo: Repository, input: EnvironmentSnapshotScope) {
  const scope = envScope(input.appId, input.environmentId);
  for (let attempt = 0; attempt < 3; attempt++) {
    const version = await readSourceVersion(repo, input);
    const snapshot = await buildEvaluationEnvironmentSnapshot(repo, scope, version);
    if ((await readSourceVersion(repo, input)) === version) return snapshot;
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
    this.sql.exec(`CREATE TABLE IF NOT EXISTS environment_snapshot_pending (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      app_id TEXT NOT NULL, environment_id TEXT NOT NULL
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS environment_snapshot_fence (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      reset_id TEXT, blocked INTEGER NOT NULL
    )`);
  }

  async version(scope: EnvironmentSnapshotScope): Promise<number> {
    this.assertUnfenced();
    const current = this.current(scope);
    if (!current) return this.publish(scope);
    if (this.pending()) {
      this.retireSubscriptions();
      return this.publish(scope);
    }
    // Recover a D1 commit whose Worker exited before the publication call.
    // The writer queue coalesces this check across simultaneous re-pins.
    if (Date.now() - this.lastVersionCheck >= RETRY_MS) {
      if ((await readSourceVersion(this.repo, scope)) !== current.version) {
        this.retireSubscriptions();
        return this.publish(scope);
      }
      this.lastVersionCheck = Date.now();
    }
    if (!current.published) await this.publishStored(current);
    return current.version;
  }

  async publish(scope: EnvironmentSnapshotScope): Promise<number> {
    const current = this.current(scope);
    await this.invalidate(scope);
    const snapshot = await buildEnvironmentSnapshot(this.repo, scope);
    this.lastVersionCheck = Date.now();
    if (!current || current.version !== snapshot.environmentVersion) {
      if (current && current.version > snapshot.environmentVersion) {
        throw new Error("config-store: Environment version regressed");
      }
      const bytes = encodeEnvironmentSnapshot(snapshot);
      this.storage.transactionSync(() => {
        this.sql.exec("DELETE FROM environment_snapshot_chunk");
        for (let offset = 0; offset < bytes.byteLength; offset += CHUNK_BYTES) {
          this.sql.exec(
            "INSERT INTO environment_snapshot_chunk VALUES (?, ?)",
            offset / CHUNK_BYTES,
            bytes.slice(offset, offset + CHUNK_BYTES).buffer,
          );
        }
        if (current) {
          this.sql.exec(
            "INSERT INTO environment_snapshot_retirement VALUES (?, ?)",
            this.key(current),
            Date.now() + RETENTION_MS,
          );
        }
        this.sql.exec(
          "INSERT OR REPLACE INTO environment_snapshot VALUES (1, ?, ?, ?, 0, ?)",
          scope.appId,
          scope.environmentId,
          snapshot.environmentVersion,
          bytes.byteLength,
        );
        this.sql.exec("DELETE FROM environment_snapshot_pending");
      });
      await this.publishStored(this.current(scope));
    } else {
      this.sql.exec("DELETE FROM environment_snapshot_pending");
      if (!current.published) await this.publishStored(current);
    }
    return snapshot.environmentVersion;
  }

  async invalidate(scope: EnvironmentSnapshotScope): Promise<void> {
    this.assertUnfenced();
    this.current(scope);
    if (this.pending()) return;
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
    const bytes = this.readBytes(current);
    if (this.lastRepair?.version !== version || Date.now() - this.lastRepair.at >= 1_000) {
      this.lastRepair = { version, at: Date.now() };
      try {
        await this.kv.put(this.key(current), bytes);
      } catch (cause) {
        // The durable copy is authoritative. A later miss can retry the rate-limited KV write.
        console.warn("environment_snapshot_kv_repair_failed", {
          fault: serializeFault(cause),
        });
      }
    }
    return bytes;
  }

  async maintain(): Promise<boolean> {
    if (this.fence()?.blocked) return false;
    const pending = this.pending();
    const current = this.current();
    if (pending) await this.publish(pending);
    else if (current && !current.published) await this.publishStored(current);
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
    return pending !== undefined || current?.published === 0;
  }

  async teardown(): Promise<boolean> {
    this.sql.exec("INSERT OR REPLACE INTO environment_snapshot_fence VALUES (1, NULL, 1)");
    return this.purgePayload();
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
    if (current) await this.kv.delete(this.key(current));
    this.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM environment_snapshot");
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
    this.sql.exec("INSERT OR REPLACE INTO environment_snapshot_fence VALUES (1, ?, 1)", resetId);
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
      .exec<{ reset_id: string | null; blocked: number }>(
        "SELECT reset_id, blocked FROM environment_snapshot_fence",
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
    await this.kv.put(this.key(current), this.readBytes(current));
    this.sql.exec("UPDATE environment_snapshot SET published = 1");
  }

  private readBytes(current: StoredSnapshot): ArrayBuffer {
    const bytes = new Uint8Array(current.size);
    let offset = 0;
    for (const { payload } of this.sql.exec<{ payload: ArrayBuffer }>(
      "SELECT payload FROM environment_snapshot_chunk ORDER BY ordinal",
    )) {
      bytes.set(new Uint8Array(payload), offset);
      offset += payload.byteLength;
    }
    if (offset !== current.size) throw new Error("config-store: incomplete Environment snapshot");
    return bytes.buffer;
  }

  private key(current: StoredSnapshot): string {
    return configSnapshotKey(current.app_id, current.environment_id, current.version);
  }

  private async schedule(at: number): Promise<void> {
    const alarm = await this.storage.getAlarm();
    if (alarm === null || alarm > at) await this.storage.setAlarm(at);
  }
}
