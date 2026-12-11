import {
  configSnapshotKey,
  type EnvironmentConfigSnapshot,
  MAX_CONFIG_SNAPSHOT_BYTES,
} from "@splitch/contracts";
import type { EnvironmentSnapshotScope } from "./config-store-environment-snapshot-rpc";

const CHUNK_BYTES = 1024 * 1024;
const RETENTION_MS = 60 * 60_000;

export interface StoredSnapshot extends Record<string, SqlStorageValue> {
  app_id: string;
  environment_id: string;
  version: number;
  published: number;
  size: number;
}

export class EnvironmentSnapshotPublicationTooLargeError extends Error {
  constructor() {
    super("config-store: committed Environment exceeds the snapshot publication limit");
    this.name = "EnvironmentSnapshotPublicationTooLargeError";
  }
}

function encodeEnvironmentSnapshot(snapshot: EnvironmentConfigSnapshot): Uint8Array<ArrayBuffer> {
  const bytes = new TextEncoder().encode(JSON.stringify(snapshot));
  if (bytes.byteLength > MAX_CONFIG_SNAPSHOT_BYTES)
    throw new EnvironmentSnapshotPublicationTooLargeError();
  return bytes;
}

export function storeSnapshotRevision(
  storage: DurableObjectStorage,
  scope: EnvironmentSnapshotScope,
  current: StoredSnapshot | undefined,
  snapshot: EnvironmentConfigSnapshot,
): void {
  const bytes = encodeEnvironmentSnapshot(snapshot);
  storage.transactionSync(() => {
    storage.sql.exec("DELETE FROM environment_snapshot_chunk");
    for (let offset = 0; offset < bytes.byteLength; offset += CHUNK_BYTES) {
      storage.sql.exec(
        "INSERT INTO environment_snapshot_chunk VALUES (?, ?)",
        offset / CHUNK_BYTES,
        bytes.slice(offset, offset + CHUNK_BYTES).buffer,
      );
    }
    if (current) {
      storage.sql.exec(
        "INSERT INTO environment_snapshot_retirement VALUES (?, ?)",
        storedSnapshotKey(current),
        Date.now() + RETENTION_MS,
      );
    }
    storage.sql.exec(
      "INSERT OR REPLACE INTO environment_snapshot VALUES (1, ?, ?, ?, 0, ?)",
      scope.appId,
      scope.environmentId,
      snapshot.environmentVersion,
      bytes.byteLength,
    );
  });
}

export function readSnapshotBytes(sql: SqlStorage, current: StoredSnapshot): ArrayBuffer {
  const bytes = new Uint8Array(current.size);
  let offset = 0;
  for (const { payload } of sql.exec<{ payload: ArrayBuffer }>(
    "SELECT payload FROM environment_snapshot_chunk ORDER BY ordinal",
  )) {
    bytes.set(new Uint8Array(payload), offset);
    offset += payload.byteLength;
  }
  if (offset !== current.size) throw new Error("config-store: incomplete Environment snapshot");
  return bytes.buffer;
}

export function clearStoredSnapshot(storage: DurableObjectStorage): void {
  storage.transactionSync(() => {
    storage.sql.exec("DELETE FROM environment_snapshot");
    storage.sql.exec("DELETE FROM environment_snapshot_retry");
    storage.sql.exec("DELETE FROM environment_snapshot_chunk");
    storage.sql.exec("DELETE FROM environment_snapshot_pending");
  });
}

export function storedSnapshotKey(current: StoredSnapshot): string {
  return configSnapshotKey(current.app_id, current.environment_id, current.version);
}

export async function retireExpiredSnapshotKeys(
  sql: SqlStorage,
  kv: Pick<KVNamespace, "delete">,
  schedule: (at: number) => Promise<void>,
): Promise<void> {
  const due = sql
    .exec<{ key: string }>(
      "SELECT key FROM environment_snapshot_retirement WHERE retire_at <= ? ORDER BY retire_at LIMIT 100",
      Date.now(),
    )
    .toArray();
  const failures: unknown[] = [];
  for (const { key } of due) {
    try {
      await kv.delete(key);
      sql.exec("DELETE FROM environment_snapshot_retirement WHERE key = ?", key);
    } catch (cause) {
      failures.push(cause);
      sql.exec(
        "UPDATE environment_snapshot_retirement SET retire_at = ? WHERE key = ?",
        Date.now() + 60_000,
        key,
      );
    }
  }
  const next = sql
    .exec<{ at: number | null }>("SELECT MIN(retire_at) AS at FROM environment_snapshot_retirement")
    .one().at;
  if (next !== null) await schedule(Math.max(next, Date.now() + 1_000));
  if (failures.length) throw new AggregateError(failures, "Could not retire Environment snapshots");
}

export function recordSnapshotRetry(sql: SqlStorage, initialDelayMs: number): number {
  const prior = sql
    .exec<{ attempts: number }>("SELECT attempts FROM environment_snapshot_retry")
    .toArray()[0];
  const attempts = Math.min((prior?.attempts ?? 0) + 1, 7);
  const due = Date.now() + Math.min(60_000, initialDelayMs * 2 ** (attempts - 1));
  sql.exec("INSERT OR REPLACE INTO environment_snapshot_retry VALUES (1, ?, ?)", attempts, due);
  return due;
}
