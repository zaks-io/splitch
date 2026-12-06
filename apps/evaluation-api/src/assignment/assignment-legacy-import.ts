import { keyVersionOf } from "@splitch/privacy";
import type { AssignmentEntityAddress } from "./assignment-legacy-snapshot";
import {
  ASSIGNMENT_WINNER_PREFIX,
  type AssignmentWinnerStorage,
  type StoredAssignment,
} from "./assignment-winner-storage";
import type { AssignmentStoreValue } from "./assignment-store";

export async function storeLegacyAssignmentWinners(
  transaction: AssignmentWinnerStorage,
  identity: AssignmentEntityAddress,
  assignments: AssignmentStoreValue,
): Promise<void> {
  const identityVersion = keyVersionOf(identity.targetingKeyHash);
  for (const [experimentId, entry] of Object.entries(assignments)) {
    const key = `${ASSIGNMENT_WINNER_PREFIX}${experimentId}`;
    const existing = await transaction.get<StoredAssignment>(key);
    if (existing === undefined) {
      // V1's KV envelope has no source timestamp. A later cutoff removes these rows.
      await transaction.put<StoredAssignment>(key, {
        ...identity,
        experimentId,
        identityVersion,
        ...entry,
      });
    } else if (
      existing.runId !== entry.runId ||
      existing.variant !== entry.variant ||
      existing.firstExposure?.delivery
    ) {
      throw new Error(`Cannot reconcile legacy Assignment for Experiment "${experimentId}"`);
    }
  }
}
