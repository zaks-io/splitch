import {
  configSnapshotKey,
  type EnvironmentConfigSnapshot,
  MAX_CONFIG_SNAPSHOT_BYTES,
} from "@splitch/contracts";
import { appScope, envScope, type Repository } from "@splitch/db";
import { serializeFault } from "@splitch/observability/worker";
import { buildEvaluationEnvironmentSnapshot } from "./integration-snapshot";

const CHUNK_BYTES = 1024 * 1024;
const RETENTION_MS = 60 * 60_000;
const RETRY_MS = 1_000;

export interface EnvironmentSnapshotScope {
  appId: string;
  environmentId: string;
}

interface StoredSnapshot extends Record<string, SqlStorageValue> {
  app_id: string;
  environment_id: string;
  version: number;
  published: number;
  size: number;
}

export class EnvironmentSnapshotSizeError extends Error {
  constructor() {
    super(
      "Environment snapshot exceeds 20 MiB. Reduce the Flag, Variant, or Targeting Rule configuration in this Environment.",
    );
    this.name = "EnvironmentSnapshotSizeError";
  }
}

export function encodeEnvironmentSnapshot(
  snapshot: EnvironmentConfigSnapshot,
): Uint8Array<ArrayBuffer> {
  const bytes = new TextEncoder().encode(JSON.stringify(snapshot));
  if (bytes.byteLength > MAX_CONFIG_SNAPSHOT_BYTES) throw new EnvironmentSnapshotSizeError();
  return bytes;
}

export async function buildEnvironmentSnapshot(repo: Repository, input: EnvironmentSnapshotScope) {
  const scope = envScope(input.appId, input.environmentId);
  const getVersion = async () => {
    const environment = await repo.identity.getEnvironment(
      appScope(input.appId),
      input.environmentId,
    );
    if (
      !environment ||
      (environment.expiresAt !== null && Date.parse(environment.expiresAt) <= Date.now())
    ) {
      throw new Error("config-store: Environment is unavailable");
    }
    return environment.configVersion;
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    const version = await getVersion();
    const snapshot = await buildEvaluationEnvironmentSnapshot(repo, scope, version);
    if ((await getVersion()) === version) return snapshot;
  }
  throw new Error("config-store: Environment changed while building its snapshot");
}

/** Invoked under the Config Store's mutation queue, including RPCs and alarm work. */
export class EnvironmentSnapshots {
  private readonly sql: SqlStorage;
  private lastRepair: { version: number; at: number } | undefined;

  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly kv: KVNamespace,
    private readonly repo: Repository,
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
  }

  async version(scope: EnvironmentSnapshotScope): Promise<number> {
    const current = this.current(scope);
    if (this.pending() || !current) return this.publish(scope);
    if (!current.published) await this.publishStored(current);
    return current.version;
  }

  async publish(scope: EnvironmentSnapshotScope): Promise<number> {
    const current = this.current(scope);
    await this.invalidate(scope);
    const snapshot = await buildEnvironmentSnapshot(this.repo, scope);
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
          version,
          cause: serializeFault(cause),
        });
      }
    }
    return bytes;
  }

  async maintain(): Promise<boolean> {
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

  async teardown(): Promise<void> {
    const current = this.current();
    if (current) await this.kv.delete(this.key(current));
    for (const { key } of this.sql.exec<{ key: string }>(
      "SELECT key FROM environment_snapshot_retirement",
    )) {
      await this.kv.delete(key);
    }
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
