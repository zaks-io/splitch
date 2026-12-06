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

function encodeEnvironmentSnapshot(snapshot: EnvironmentConfigSnapshot): Uint8Array<ArrayBuffer> {
  const bytes = new TextEncoder().encode(JSON.stringify(snapshot));
  if (bytes.byteLength > MAX_CONFIG_SNAPSHOT_BYTES)
    throw new Error("config-store: committed Environment exceeds the snapshot publication limit");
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
