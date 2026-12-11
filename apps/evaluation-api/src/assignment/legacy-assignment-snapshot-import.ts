import { DurableObject } from "cloudflare:workers";
import { DeliveryResetLock } from "@splitch/privacy";
import type { AssignmentKv } from "./assignment-store";
import type { HoldoverWriteAppInventoryNamespace } from "./holdover-write-app-inventory";
import {
  importLegacyAssignmentRows,
  type LegacyAssignmentImportCounts,
  type LegacyAssignmentSnapshotManifest,
  MAX_LEGACY_ASSIGNMENT_ROWS_PER_STEP,
  publishLegacyAssignmentProof,
  verifyLegacyAssignmentChunk,
  verifyLegacyAssignmentManifest,
} from "./prepare-legacy-assignment-snapshot";

interface AssignmentKvWriter {
  put: AssignmentKv["put"];
}

interface LegacyAssignmentSnapshotImportEnv {
  ASSIGNMENT_SNAPSHOT_MANIFEST_SHA256: string;
  ASSIGNMENT_SNAPSHOT_NAMESPACE_ID: string;
  ASSIGNMENT_SNAPSHOT_SOURCE: Pick<R2Bucket, "get">;
  ASSIGNMENTS_KV: AssignmentKvWriter;
  HOLDOVER_WRITE_APP_INVENTORY: HoldoverWriteAppInventoryNamespace;
}

interface SlicePosition {
  chunk: number;
  offset: number;
}

interface RetrySlice {
  position: SlicePosition;
  counts: LegacyAssignmentImportCounts;
}

interface Checkpoint {
  digest: string;
  namespaceId: string;
  next: SlicePosition;
  previousKey: string;
  lastRetry?: string;
  counts: LegacyAssignmentImportCounts;
  state: string | null;
}

const CHECKPOINT_KEY = "checkpoint";
const RETRY_PREFIX = "retry:";
const EMPTY_COUNTS = { imported: 0, fenced: 0, retryRequired: 0 };

/** Export from a private maintenance Worker. Each object owns one approved manifest. */
export class LegacyAssignmentSnapshotImport extends DurableObject<LegacyAssignmentSnapshotImportEnv> {
  private readonly lock = new DeliveryResetLock();

  override async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/advance") {
      return new Response(null, { status: 404 });
    }
    const digest = this.env.ASSIGNMENT_SNAPSHOT_MANIFEST_SHA256;
    if (!/^[a-f0-9]{64}$/u.test(digest) || this.ctx.id.name !== digest) {
      throw new Error(
        "Use the approved legacy Assignment manifest SHA256 as the Durable Object name",
      );
    }
    return this.lock.exclusive(async () => Response.json(await this.advance(digest)));
  }

  private async advance(digest: string) {
    const namespaceId = this.env.ASSIGNMENT_SNAPSHOT_NAMESPACE_ID;
    const manifest = JSON.parse(
      await this.readObject(digest, "manifest.json"),
    ) as LegacyAssignmentSnapshotManifest;
    await verifyLegacyAssignmentManifest(manifest, digest, namespaceId);
    let checkpoint = await this.loadCheckpoint(digest, namespaceId);
    if (checkpoint.next.chunk < manifest.chunks.length) {
      checkpoint = await this.scanSlice(checkpoint, manifest);
    } else if (checkpoint.counts.retryRequired > 0) {
      checkpoint = await this.retrySlice(checkpoint, manifest);
    } else if (checkpoint.state === null) {
      const expectedRows = manifest.chunks.reduce((count, chunk) => count + chunk.keyCount, 0);
      if (checkpoint.counts.imported + checkpoint.counts.fenced !== expectedRows) {
        throw new Error("Legacy Assignment snapshot checkpoint does not cover the approved rows");
      }
      // Coverage is durable before this call. Rewriting the same proof after a lost ack is safe.
      const state = await publishLegacyAssignmentProof(this.env.ASSIGNMENTS_KV, digest);
      checkpoint = { ...checkpoint, previousKey: "", state };
      await this.ctx.storage.put(CHECKPOINT_KEY, checkpoint);
    }
    return {
      state: checkpoint.state,
      next: checkpoint.next,
      chunks: manifest.chunks.length,
      ...checkpoint.counts,
    };
  }

  private async loadCheckpoint(digest: string, namespaceId: string): Promise<Checkpoint> {
    const stored = await this.ctx.storage.get<Checkpoint>(CHECKPOINT_KEY);
    if (stored !== undefined) {
      if (stored.digest !== digest || stored.namespaceId !== namespaceId) {
        throw new Error("Legacy Assignment snapshot checkpoint belongs to another approval");
      }
      return stored;
    }
    const initial = {
      digest,
      namespaceId,
      next: { chunk: 0, offset: 0 },
      previousKey: "",
      counts: EMPTY_COUNTS,
      state: null,
    };
    await this.ctx.storage.put(CHECKPOINT_KEY, initial);
    return initial;
  }

  private async scanSlice(checkpoint: Checkpoint, manifest: LegacyAssignmentSnapshotManifest) {
    const position = checkpoint.next;
    const result = await this.importSlice(
      manifest,
      checkpoint.digest,
      position,
      checkpoint.previousKey,
    );
    const next = {
      ...checkpoint,
      next: result.next,
      previousKey: result.previousKey,
      counts: replaceCounts(checkpoint.counts, result.counts),
    };
    await this.saveSlice(next, retryKey(position), { position, counts: result.counts });
    return next;
  }

  private async retrySlice(checkpoint: Checkpoint, manifest: LegacyAssignmentSnapshotManifest) {
    const options = { prefix: RETRY_PREFIX, limit: 1 };
    let pending = await this.ctx.storage.list<RetrySlice>({
      ...options,
      startAfter: checkpoint.lastRetry,
    });
    if (pending.size === 0 && checkpoint.lastRetry !== undefined) {
      pending = await this.ctx.storage.list<RetrySlice>(options);
    }
    const first = pending.entries().next().value;
    if (first === undefined) throw new Error("Missing legacy Assignment snapshot retry checkpoint");
    const [key, { position, counts }] = first;
    // The same pinned slice already passed the cross-chunk ordering check during scanning.
    const result = await this.importSlice(manifest, checkpoint.digest, position, "");
    const next = {
      ...checkpoint,
      lastRetry: key,
      counts: replaceCounts(checkpoint.counts, result.counts, counts),
    };
    await this.saveSlice(next, key, { position, counts: result.counts });
    return next;
  }

  private async importSlice(
    manifest: LegacyAssignmentSnapshotManifest,
    digest: string,
    position: SlicePosition,
    previousKey: string,
  ) {
    const { chunk, offset } = position;
    const rows = await verifyLegacyAssignmentChunk(
      manifest,
      chunk,
      await this.readObject(digest, `chunks/${chunk}.json`),
    );
    const slice = rows.slice(offset, offset + MAX_LEGACY_ASSIGNMENT_ROWS_PER_STEP);
    const end = offset + slice.length;
    const next = end === rows.length ? { chunk: chunk + 1, offset: 0 } : { chunk, offset: end };
    const imported = await importLegacyAssignmentRows(
      this.env.HOLDOVER_WRITE_APP_INVENTORY,
      slice,
      previousKey,
    );
    return { ...imported, next };
  }

  private saveSlice(checkpoint: Checkpoint, key: string, retry: RetrySlice) {
    return this.ctx.storage.transaction(async (transaction) => {
      await transaction.put(CHECKPOINT_KEY, checkpoint);
      if (retry.counts.retryRequired > 0) await transaction.put(key, retry);
      else await transaction.delete(key);
    });
  }

  private async readObject(digest: string, path: string) {
    const object = await this.env.ASSIGNMENT_SNAPSHOT_SOURCE.get(
      `legacy-assignments/${digest}/${path}`,
    );
    if (object === null) throw new Error(`Missing approved legacy Assignment snapshot ${path}`);
    return object.text();
  }
}

function retryKey(position: SlicePosition) {
  return `${RETRY_PREFIX}${position.chunk}:${position.offset}`;
}

function replaceCounts(
  total: LegacyAssignmentImportCounts,
  current: LegacyAssignmentImportCounts,
  previous = EMPTY_COUNTS,
): LegacyAssignmentImportCounts {
  return {
    imported: total.imported + current.imported - previous.imported,
    fenced: total.fenced + current.fenced - previous.fenced,
    retryRequired: total.retryRequired + current.retryRequired - previous.retryRequired,
  };
}
