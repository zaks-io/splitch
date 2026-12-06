import { assignmentKey } from "@splitch/contracts";
import { keyVersionOf } from "@splitch/privacy";
import {
  extendAppIdentityResetFence,
  isAppIdentityVersionReset,
  readAppIdentityResetFence,
} from "./app-identity-reset-fence";
import type { AssignmentStoreEntry, AssignmentStoreValue } from "./assignment-store";
import {
  type AssignmentKv,
  type AssignmentStorePutResult,
  type HashedAssignmentPutInput,
  mergeAssignmentValue,
  readAssignmentValue,
  serializeAssignmentValue,
} from "./assignment-store";
import type { FirstExposureDelivery, FirstExposureReservation } from "./first-exposure";

// The DO is per-ENTITY (assignmentWriterName), so storage keys carry the
// experimentId: one entity can hold a first-touch winner per Experiment.
const STORAGE_KEY_PREFIX = "assignment:";
const ENTITY_DELETION_CUTOFF_KEY = "privacy:entity-deletion-cutoff";

export interface AssignmentWriterStorage {
  get<T>(key: string): Promise<T | undefined>;
  get<T>(keys: string[]): Promise<Map<string, T>>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean | undefined>;
  list<T>(options: { prefix: string }): Promise<Map<string, T>>;
}

export type WaitUntil = (promise: Promise<unknown>) => void;

interface StoredAssignment extends HashedAssignmentPutInput {
  /** Optional for winners written before first-touch delivery moved to this DO. */
  readonly firstExposure?: {
    readonly receipt: string;
    readonly delivery: FirstExposureDelivery | null;
    readonly projected: boolean;
    readonly retryAt?: number;
    readonly retryDelayMs?: number;
  };
}

export interface AssignmentWriterExport {
  assignments: AssignmentStoreValue;
  tombstoned: boolean;
  proof: "assignment-do-winners-exported-v1";
}

export interface AssignmentWriterAppResetProof {
  assignments: AssignmentStoreValue;
  fencedIdentityVersions: readonly string[];
  proof: "assignment-do-app-reset-v1";
}

interface EntityDeletionCutoff {
  readonly deleteBeforeTsMs: number;
}

export class AssignmentStoreWriter {
  constructor(
    private readonly storage: AssignmentWriterStorage,
    private readonly kv: AssignmentKv,
    /** Retained for call-site compatibility; put awaits write-through so HTTP
     * success means the Entity KV blob is visible (SPL-346 completion rule). */
    waitUntil: WaitUntil,
  ) {
    void waitUntil;
  }

  async getWinners(
    experimentIds: readonly string[],
    identityVersion: string,
  ): Promise<{ winners: AssignmentStoreValue; pendingExperimentIds: string[] }> {
    await this.assertIdentityVersion(identityVersion);
    const keys = experimentIds.map((id) => `${STORAGE_KEY_PREFIX}${id}`);
    const winners: AssignmentStoreValue = {};
    const pendingExperimentIds: string[] = [];
    // Durable Object Storage accepts at most 128 keys per get.
    for (let offset = 0; offset < keys.length; offset += 128) {
      const rows = await this.storage.get<StoredAssignment>(keys.slice(offset, offset + 128));
      for (const [key, row] of rows) {
        if (key !== `${STORAGE_KEY_PREFIX}${row.experimentId}`)
          throw new Error("Invalid stored Assignment identity");
        winners[row.experimentId] = entryFrom(row);
        if (row.firstExposure?.delivery) pendingExperimentIds.push(row.experimentId);
      }
    }
    return { winners, pendingExperimentIds };
  }

  async put(input: HashedAssignmentPutInput): Promise<AssignmentStorePutResult> {
    if (!(await this.admitSource(input))) {
      throw new Error("assignment-store: Assignment predates Entity deletion cutoff");
    }
    const storageKey = `${STORAGE_KEY_PREFIX}${input.experimentId}`;
    const existing = await this.storage.get<StoredAssignment>(storageKey);
    if (existing !== undefined) {
      if (existing.firstExposure?.delivery) {
        throw new Error("assignment-store: first Exposure delivery is pending");
      }
      await this.writeThrough(existing);
      return { status: "existing", assignment: entryFrom(existing) };
    }

    await this.storage.put(storageKey, input);
    await this.writeThrough(input);
    return { status: "stored", assignment: entryFrom(input) };
  }

  async reserve(
    input: HashedAssignmentPutInput,
    receipt: string,
    delivery: FirstExposureDelivery,
    armAlarm: () => Promise<void>,
  ): Promise<FirstExposureReservation> {
    if (!(await this.admitSource(input))) return { status: "suppressed" };
    const storageKey = `${STORAGE_KEY_PREFIX}${input.experimentId}`;
    const existing = await this.storage.get<StoredAssignment>(storageKey);
    if (existing !== undefined) return reservation(existing, receipt);

    // Set the alarm before the record. A crash can leave an empty wakeup, but
    // cannot leave a durable reservation without an alarm or its delivery.
    await armAlarm();
    const stored = { ...input, firstExposure: { receipt, delivery, projected: false } };
    await this.storage.put(storageKey, stored);
    return reservation(stored, receipt);
  }

  async complete(
    experimentId: string,
    deliver: (delivery: FirstExposureDelivery) => Promise<void>,
    assertAppWritable: (appId: string) => Promise<void>,
    expectedReceipt?: string,
  ): Promise<AssignmentStoreEntry | null> {
    const storageKey = `${STORAGE_KEY_PREFIX}${experimentId}`;
    const stored = await this.storage.get<StoredAssignment>(storageKey);
    if (stored === undefined || !(await this.admitSource(stored))) return null;
    const firstExposure = stored.firstExposure;
    if (expectedReceipt !== undefined && firstExposure?.receipt !== expectedReceipt) return null;
    if (firstExposure === undefined || firstExposure.projected) return entryFrom(stored);
    await assertAppWritable(stored.appId);
    if (firstExposure.delivery !== null) {
      await deliver(firstExposure.delivery);
      await this.storage.put(storageKey, {
        ...stored,
        firstExposure: { ...firstExposure, delivery: null },
      });
    }
    await this.writeThrough(stored);
    await this.storage.put(storageKey, {
      ...stored,
      firstExposure: { ...firstExposure, delivery: null, projected: true },
    });
    return entryFrom(stored);
  }

  async nextPendingExperiment(): Promise<{ id: string; retryAt: number } | undefined> {
    const stored = await this.storage.list<StoredAssignment>({ prefix: STORAGE_KEY_PREFIX });
    let next: { id: string; retryAt: number } | undefined;
    for (const entry of stored.values()) {
      if (entry.firstExposure?.projected !== false) continue;
      const retryAt = entry.firstExposure.retryAt ?? 0;
      if (next === undefined || retryAt < next.retryAt) next = { id: entry.experimentId, retryAt };
    }
    return next;
  }

  async deferFirstExposure(experimentId: string, now: number): Promise<void> {
    const key = `${STORAGE_KEY_PREFIX}${experimentId}`;
    const stored = await this.storage.get<StoredAssignment>(key);
    if (stored?.firstExposure?.projected === false) {
      const retryDelayMs = Math.min((stored.firstExposure.retryDelayMs ?? 15_000) * 2, 3_600_000);
      await this.storage.put(key, {
        ...stored,
        firstExposure: { ...stored.firstExposure, retryDelayMs, retryAt: now + retryDelayMs },
      });
    }
  }

  private async admitSource(input: HashedAssignmentPutInput): Promise<boolean> {
    if (input.sourceCreatedAtMs === undefined || !Number.isFinite(input.sourceCreatedAtMs)) {
      throw new Error("assignment-store: sourceCreatedAtMs is required");
    }
    const identityVersion = input.identityVersion ?? keyVersionOf(input.targetingKeyHash);
    await this.assertIdentityVersion(identityVersion);
    const cutoff = await this.storage.get<EntityDeletionCutoff>(ENTITY_DELETION_CUTOFF_KEY);
    return cutoff === undefined || input.sourceCreatedAtMs > cutoff.deleteBeforeTsMs;
  }

  async deleteEntity(
    identity: Pick<HashedAssignmentPutInput, "appId" | "idType" | "targetingKeyHash">,
    deleteBeforeTsMs: number,
  ): Promise<string> {
    if (!Number.isFinite(deleteBeforeTsMs)) {
      throw new Error("assignment-store: deleteBeforeTsMs must be finite");
    }
    const previous = await this.storage.get<EntityDeletionCutoff>(ENTITY_DELETION_CUTOFF_KEY);
    const cutoff = Math.max(
      previous?.deleteBeforeTsMs ?? Number.NEGATIVE_INFINITY,
      deleteBeforeTsMs,
    );
    const stored = await this.storage.list<StoredAssignment>({ prefix: STORAGE_KEY_PREFIX });
    for (const [key, assignment] of stored) {
      if (assignment.sourceCreatedAtMs === undefined || assignment.sourceCreatedAtMs <= cutoff) {
        await this.storage.delete(key);
      }
    }
    await this.storage.put(ENTITY_DELETION_CUTOFF_KEY, { deleteBeforeTsMs: cutoff });
    await this.rewriteKvFromDurableWinners(identity);
    return "assignment-do-cutoff-tombstone-v2";
  }

  async resetApp(
    identity: Pick<HashedAssignmentPutInput, "appId" | "idType" | "targetingKeyHash">,
    destroyedVersions: readonly string[],
  ): Promise<AssignmentWriterAppResetProof> {
    const fencedIdentityVersions = await extendAppIdentityResetFence(
      this.storage,
      destroyedVersions,
    );
    const stored = await this.storage.list<StoredAssignment>({ prefix: STORAGE_KEY_PREFIX });
    for (const key of stored.keys()) await this.storage.delete(key);
    await this.rewriteKvFromDurableWinners(identity);
    const assignments = (await this.exportEntity()).assignments;
    if (Object.keys(assignments).length > 0) {
      throw new Error("assignment-store: App reset winner purge proof is not empty");
    }
    return { assignments, fencedIdentityVersions, proof: "assignment-do-app-reset-v1" };
  }

  async exportEntity(): Promise<AssignmentWriterExport> {
    const stored = await this.storage.list<StoredAssignment>({ prefix: STORAGE_KEY_PREFIX });
    const assignments: AssignmentStoreValue = {};
    for (const [key, assignment] of stored) {
      const experimentId = key.slice(STORAGE_KEY_PREFIX.length);
      if (!experimentId || assignment.experimentId !== experimentId) {
        throw new Error("assignment-store: durable winner key is invalid");
      }
      assignments[experimentId] = entryFrom(assignment);
    }
    return {
      assignments,
      tombstoned:
        (await this.storage.get<EntityDeletionCutoff>(ENTITY_DELETION_CUTOFF_KEY)) !== undefined ||
        (await readAppIdentityResetFence(this.storage)).length > 0,
      proof: "assignment-do-winners-exported-v1",
    };
  }

  private async assertIdentityVersion(identityVersion: string): Promise<void> {
    if (await isAppIdentityVersionReset(this.storage, identityVersion)) {
      throw new Error("assignment-store: App identity generation was reset");
    }
  }

  private async writeThrough(input: HashedAssignmentPutInput): Promise<void> {
    const key = assignmentKey(input.appId, input.idType, input.targetingKeyHash);
    const current = await readAssignmentValue(this.kv, key);
    const next = mergeAssignmentValue(current, input);
    if (next === current) {
      return; // already visible in KV — nothing to re-assert
    }
    await this.kv.put(key, serializeAssignmentValue(next));
  }

  private async rewriteKvFromDurableWinners(
    identity: Pick<HashedAssignmentPutInput, "appId" | "idType" | "targetingKeyHash">,
  ): Promise<void> {
    if (this.kv.delete === undefined) {
      throw new Error("assignment-store: Assignment KV delete is unavailable");
    }
    const stored = await this.storage.list<StoredAssignment>({ prefix: STORAGE_KEY_PREFIX });
    let value: AssignmentStoreValue = {};
    for (const assignment of stored.values()) {
      if (!assignment.firstExposure?.delivery) value = mergeAssignmentValue(value, assignment);
    }
    const key = assignmentKey(identity.appId, identity.idType, identity.targetingKeyHash);
    if (Object.keys(value).length === 0) await this.kv.delete(key);
    else await this.kv.put(key, serializeAssignmentValue(value));
  }
}

function reservation(stored: StoredAssignment, receipt: string): FirstExposureReservation {
  return {
    status: "reserved",
    assignment: entryFrom(stored),
    owned: stored.firstExposure?.receipt === receipt,
    pending: stored.firstExposure?.projected === false,
    receipt: stored.firstExposure?.receipt ?? null,
  };
}

function entryFrom(input: Pick<StoredAssignment, "runId" | "variant">): AssignmentStoreEntry {
  return { runId: input.runId, variant: input.variant };
}
