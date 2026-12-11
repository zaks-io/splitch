import type {
  AssignmentStoreEntry,
  AssignmentStoreValue,
  HashedAssignmentPutInput,
} from "./assignment-store";
import type { FirstExposureDelivery } from "./first-exposure";

// The DO is per-ENTITY (assignmentWriterName), so storage keys carry the
// experimentId: one entity can hold a first-touch winner per Experiment.
export const ASSIGNMENT_WINNER_PREFIX = "assignment:";

export interface AssignmentWinnerStorage {
  get<T>(key: string): Promise<T | undefined>;
  get<T>(keys: string[]): Promise<Map<string, T>>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean | undefined>;
  list<T>(options: { prefix: string }): Promise<Map<string, T>>;
}

export interface AssignmentWriterStorage
  extends AssignmentWinnerStorage,
    Pick<DurableObjectStorage, "getAlarm" | "setAlarm"> {
  transaction<T>(run: (transaction: AssignmentWinnerStorage) => Promise<T>): Promise<T>;
}

export interface StoredAssignment extends HashedAssignmentPutInput {
  readonly projectionVersion?: number;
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

export function assignmentEntry(
  row: Pick<StoredAssignment, "runId" | "variant">,
): AssignmentStoreEntry {
  return { runId: row.runId, variant: row.variant };
}

export async function* readAssignmentRows(
  storage: AssignmentWinnerStorage,
  experimentIds: readonly string[],
) {
  const keys = experimentIds.map((id) => `${ASSIGNMENT_WINNER_PREFIX}${id}`);
  // Durable Object Storage accepts at most 128 keys per get.
  for (let offset = 0; offset < keys.length; offset += 128) {
    const rows = await storage.get<StoredAssignment>(keys.slice(offset, offset + 128));
    for (const [key, row] of rows) {
      if (key !== `${ASSIGNMENT_WINNER_PREFIX}${row.experimentId}`)
        throw new Error("Invalid stored Assignment identity");
      yield row;
    }
  }
}
