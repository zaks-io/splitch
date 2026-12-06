import { keyVersionOf } from "@splitch/privacy";
import type { AssignmentEntityAddress } from "./assignment-legacy-snapshot";
import type { AssignmentStoreValue } from "./assignment-store";
import {
  ASSIGNMENT_WINNER_PREFIX,
  type AssignmentWinnerStorage,
  assignmentEntry,
  type StoredAssignment,
} from "./assignment-winner-storage";

export async function storeLegacyAssignmentWinners(
  transaction: AssignmentWinnerStorage,
  identity: AssignmentEntityAddress,
  assignments: AssignmentStoreValue,
): Promise<AssignmentStoreValue> {
  const storedAssignments: AssignmentStoreValue = {};
  const identityVersion = keyVersionOf(identity.targetingKeyHash);
  for (const [experimentId, entry] of Object.entries(assignments)) {
    const key = `${ASSIGNMENT_WINNER_PREFIX}${experimentId}`;
    const existing = await transaction.get<StoredAssignment>(key);
    const replacement = reconcileWinner(existing, {
      ...identity,
      experimentId,
      identityVersion,
      ...entry,
    });
    if (replacement !== existing) await transaction.put(key, replacement);
    const stored = await transaction.get<StoredAssignment>(key);
    if (!stored) throw new Error(`Missing imported Assignment for Experiment "${experimentId}"`);
    storedAssignments[experimentId] = assignmentEntry(stored);
  }
  return storedAssignments;
}

function reconcileWinner(existing: StoredAssignment | undefined, legacy: StoredAssignment) {
  if (existing === undefined) return legacy;
  if (existing.runId !== legacy.runId || existing.variant !== legacy.variant) {
    throw new Error(`Cannot reconcile legacy Assignment for Experiment "${legacy.experimentId}"`);
  }
  const firstExposure = existing.firstExposure;
  // V1's KV envelope cannot attest the pending reservation's event or timestamp.
  if (firstExposure?.delivery) return legacy;
  if (firstExposure?.projected !== false) return existing;
  // Delivery was already acknowledged, and the snapshot confirms publication.
  return {
    ...existing,
    firstExposure: { receipt: firstExposure.receipt, projected: true, delivery: null },
  };
}
