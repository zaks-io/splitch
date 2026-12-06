import { assignmentKey } from "@splitch/contracts";
import { keyVersionOf } from "@splitch/privacy";
import {
  extendAppIdentityResetFence,
  isAppIdentityVersionReset,
  readAppIdentityResetFence,
} from "./app-identity-reset-fence";
import { storeLegacyAssignmentWinners } from "./assignment-legacy-import";
import type { AssignmentEntityAddress } from "./assignment-legacy-snapshot";
import { AssignmentProjection } from "./assignment-projection";
import type {
  AssignmentKv,
  AssignmentStoreEntry,
  AssignmentStorePutResult,
  AssignmentStoreValue,
  HashedAssignmentPutInput,
} from "./assignment-store";
import {
  ASSIGNMENT_WINNER_PREFIX,
  type AssignmentWriterAppResetProof,
  type AssignmentWriterExport,
  type AssignmentWriterStorage,
  assignmentEntry,
  type StoredAssignment,
} from "./assignment-winner-storage";
import type { FirstExposureDelivery, FirstExposureReservation } from "./first-exposure";

const ENTITY_DELETION_CUTOFF_KEY = "privacy:entity-deletion-cutoff";
type EntityGate = <T>(run: () => Promise<T>) => Promise<T>;
type WaitUntilTime = (retryAt: number) => Promise<void>;
interface EntityDeletionCutoff {
  readonly deleteBeforeTsMs: number;
}

export class AssignmentStoreWriter {
  private readonly projection: AssignmentProjection;

  constructor(
    private readonly storage: AssignmentWriterStorage,
    kv: AssignmentKv,
    private readonly exclusive: EntityGate,
    private readonly waitUntilTime: WaitUntilTime = waitForProjectionTime,
    private readonly requireSnapshot: () => Promise<void> = async () => {},
  ) {
    this.projection = new AssignmentProjection(storage, kv);
  }

  async getWinners(experimentIds: readonly string[], identityVersion: string) {
    await this.assertIdentityVersion(identityVersion);
    await this.requireSnapshot();
    return this.readWinners(experimentIds);
  }

  async getActivationWinners(experimentIds: readonly string[], identityVersion: string) {
    if (await isAppIdentityVersionReset(this.storage, identityVersion)) {
      return { assignments: {}, tombstoned: true };
    }
    await this.requireSnapshot();
    const { winners: assignments, pendingExperimentIds } = await this.readWinners(experimentIds);
    for (const id of pendingExperimentIds) delete assignments[id];
    return { assignments, tombstoned: await this.hasPrivacyFence() };
  }

  private async readWinners(experimentIds: readonly string[]) {
    const keys = experimentIds.map((id) => `${ASSIGNMENT_WINNER_PREFIX}${id}`);
    const winners: AssignmentStoreValue = {};
    const pendingExperimentIds: string[] = [];
    // Durable Object Storage accepts at most 128 keys per get.
    for (let offset = 0; offset < keys.length; offset += 128) {
      const rows = await this.storage.get<StoredAssignment>(keys.slice(offset, offset + 128));
      for (const [key, row] of rows) {
        if (key !== `${ASSIGNMENT_WINNER_PREFIX}${row.experimentId}`)
          throw new Error("Invalid stored Assignment identity");
        if (row.firstExposure?.delivery) pendingExperimentIds.push(row.experimentId);
        winners[row.experimentId] = assignmentEntry(row);
      }
    }
    return { winners, pendingExperimentIds };
  }

  async put(input: HashedAssignmentPutInput): Promise<AssignmentStorePutResult> {
    const key = `${ASSIGNMENT_WINNER_PREFIX}${input.experimentId}`;
    const { result, version } = await this.exclusive(async () => {
      await this.requireAdmitted(input);
      await this.requireSnapshot();
      const existing = await this.storage.get<StoredAssignment>(key);
      if (existing?.firstExposure?.delivery) {
        throw new Error("assignment-store: first Exposure delivery is pending");
      }
      const winner = existing ?? input;
      let version = existing?.projectionVersion;
      if (version === undefined) {
        version = await this.projection.markDirty(projectionKey(input));
        await this.storage.put<StoredAssignment>(key, { ...winner, projectionVersion: version });
      }
      return {
        result: {
          status: existing === undefined ? "stored" : "existing",
          assignment: assignmentEntry(winner),
        } satisfies AssignmentStorePutResult,
        version,
      };
    });

    // Legacy outboxes still require a KV-complete acknowledgment. Waiting outside
    // the gate lets sibling writes join the same projection and lets a purge fence us.
    await this.waitForProjection(() =>
      this.exclusive(async () => {
        await this.requireAdmitted(input);
        if ((await this.storage.get<StoredAssignment>(key))?.projectionVersion !== version) {
          throw new Error("assignment-store: winner was purged before projection");
        }
        return this.flushProjection(version);
      }),
    );
    return result;
  }

  private async requireAdmitted(input: HashedAssignmentPutInput): Promise<void> {
    if (!(await this.admitSource(input))) {
      throw new Error("assignment-store: Assignment predates Entity deletion cutoff");
    }
  }

  async reserve(
    input: HashedAssignmentPutInput,
    receipt: string,
    delivery: FirstExposureDelivery,
    armAlarm: () => Promise<void>,
  ): Promise<FirstExposureReservation> {
    if (!(await this.admitSource(input))) return { status: "suppressed" };
    await this.requireSnapshot();
    const storageKey = `${ASSIGNMENT_WINNER_PREFIX}${input.experimentId}`;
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
    const storageKey = `${ASSIGNMENT_WINNER_PREFIX}${experimentId}`;
    const stored = await this.storage.get<StoredAssignment>(storageKey);
    if (stored === undefined) return null;
    await this.requireSnapshot();
    const firstExposure = stored.firstExposure;
    if (expectedReceipt !== undefined && firstExposure?.receipt !== expectedReceipt) return null;
    if (firstExposure !== undefined && !(await this.admitSource(stored))) return null;
    if (
      firstExposure === undefined ||
      firstExposure.projected ||
      stored.projectionVersion !== undefined
    ) {
      return assignmentEntry(stored);
    }
    await assertAppWritable(stored.appId);
    if (firstExposure.delivery !== null) await deliver(firstExposure.delivery);

    // The delivery checkpoint and its projection version share one durable row.
    const projectionVersion = await this.projection.markDirty(projectionKey(stored));
    await this.storage.put<StoredAssignment>(storageKey, {
      ...stored,
      projectionVersion,
      firstExposure: { ...firstExposure, delivery: null },
    });
    return assignmentEntry(stored);
  }

  async nextPendingExperiment(): Promise<{ id: string; retryAt: number } | undefined> {
    const stored = await this.storage.list<StoredAssignment>({ prefix: ASSIGNMENT_WINNER_PREFIX });
    let next: { id: string; retryAt: number } | undefined;
    for (const entry of stored.values()) {
      if (entry.firstExposure?.projected !== false || entry.projectionVersion !== undefined)
        continue;
      const retryAt = entry.firstExposure.retryAt ?? 0;
      if (next === undefined || retryAt < next.retryAt) next = { id: entry.experimentId, retryAt };
    }
    return next;
  }

  nextProjection(): Promise<number | undefined> {
    return this.projection.next();
  }

  flushProjection(version?: number): Promise<number | undefined> {
    return this.projection.flush(async () => {
      if (!(await this.hasPrivacyFence())) await this.requireSnapshot();
      return this.confirmedWinners();
    }, version);
  }

  async deferFirstExposure(experimentId: string, now: number): Promise<void> {
    const key = `${ASSIGNMENT_WINNER_PREFIX}${experimentId}`;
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

  async deleteEntity(identity: AssignmentEntityAddress, deleteBeforeTsMs: number): Promise<string> {
    if (!Number.isFinite(deleteBeforeTsMs)) {
      throw new Error("assignment-store: deleteBeforeTsMs must be finite");
    }
    const version = await this.projection.markDirty(projectionKey(identity));
    await this.storage.transaction(async (transaction) => {
      const previous = await transaction.get<EntityDeletionCutoff>(ENTITY_DELETION_CUTOFF_KEY);
      const cutoff = Math.max(previous?.deleteBeforeTsMs ?? -Infinity, deleteBeforeTsMs);
      await transaction.put(ENTITY_DELETION_CUTOFF_KEY, { deleteBeforeTsMs: cutoff });
      const stored = await transaction.list<StoredAssignment>({ prefix: ASSIGNMENT_WINNER_PREFIX });
      for (const [key, assignment] of stored) {
        if ((assignment.sourceCreatedAtMs ?? -Infinity) <= cutoff) await transaction.delete(key);
      }
    });
    await this.waitForProjection(() => this.flushProjection(version));
    return "assignment-do-cutoff-tombstone-v2";
  }

  async resetApp(
    identity: AssignmentEntityAddress,
    destroyedVersions: readonly string[],
  ): Promise<AssignmentWriterAppResetProof> {
    const version = await this.projection.markDirty(projectionKey(identity));
    const fencedIdentityVersions = await this.storage.transaction(async (transaction) => {
      const fenced = await extendAppIdentityResetFence(transaction, destroyedVersions);
      const stored = await transaction.list<StoredAssignment>({ prefix: ASSIGNMENT_WINNER_PREFIX });
      for (const key of stored.keys()) await transaction.delete(key);
      return fenced;
    });
    await this.waitForProjection(() => this.flushProjection(version));
    const assignments = (await this.exportEntity()).assignments;
    if (Object.keys(assignments).length > 0) {
      throw new Error("assignment-store: App reset winner purge proof is not empty");
    }
    return { assignments, fencedIdentityVersions, proof: "assignment-do-app-reset-v1" };
  }

  async importLegacy(identity: AssignmentEntityAddress, assignments: AssignmentStoreValue) {
    if (await this.hasPrivacyFence()) return { status: "fenced" } as const;
    const stored = await this.storage.transaction((transaction) =>
      storeLegacyAssignmentWinners(transaction, identity, assignments),
    );
    return { status: "imported", assignments: stored } as const;
  }

  async exportEntity(): Promise<AssignmentWriterExport> {
    const stored = await this.storage.list<StoredAssignment>({ prefix: ASSIGNMENT_WINNER_PREFIX });
    const assignments: AssignmentStoreValue = {};
    for (const [key, assignment] of stored) {
      const experimentId = key.slice(ASSIGNMENT_WINNER_PREFIX.length);
      if (!experimentId || assignment.experimentId !== experimentId) {
        throw new Error("assignment-store: durable winner key is invalid");
      }
      assignments[experimentId] = assignmentEntry(assignment);
    }
    return {
      assignments,
      tombstoned: await this.hasPrivacyFence(),
      proof: "assignment-do-winners-exported-v1",
    };
  }

  private async assertIdentityVersion(identityVersion: string): Promise<void> {
    if (await isAppIdentityVersionReset(this.storage, identityVersion)) {
      throw new Error("assignment-store: App identity generation was reset");
    }
  }

  private async waitForProjection(flush: () => Promise<number | undefined>): Promise<void> {
    for (;;) {
      const retryAt = await flush();
      if (retryAt === undefined) return;
      await this.waitUntilTime(retryAt);
    }
  }

  private async confirmedWinners(): Promise<AssignmentStoreValue> {
    const stored = await this.storage.list<StoredAssignment>({ prefix: ASSIGNMENT_WINNER_PREFIX });
    const winners: AssignmentStoreValue = {};
    for (const assignment of stored.values()) {
      if (!assignment.firstExposure?.delivery)
        winners[assignment.experimentId] = assignmentEntry(assignment);
    }
    return winners;
  }

  async hasPrivacyFence(): Promise<boolean> {
    return (
      (await this.storage.get(ENTITY_DELETION_CUTOFF_KEY)) !== undefined ||
      (await readAppIdentityResetFence(this.storage)).length > 0
    );
  }
}

function projectionKey(identity: AssignmentEntityAddress): string {
  return assignmentKey(identity.appId, identity.idType, identity.targetingKeyHash);
}

function waitForProjectionTime(retryAt: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(retryAt - Date.now(), 0)));
}

function reservation(stored: StoredAssignment, receipt: string): FirstExposureReservation {
  return {
    status: "reserved",
    assignment: assignmentEntry(stored),
    owned: stored.firstExposure?.receipt === receipt,
    pending: stored.firstExposure?.projected === false && stored.projectionVersion === undefined,
    receipt: stored.firstExposure?.receipt ?? null,
  };
}
