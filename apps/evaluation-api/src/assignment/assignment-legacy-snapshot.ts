import { AssignmentStoreValueSchema } from "@splitch/contracts";
import type { AssignmentKv, HashedAssignmentPutInput } from "./assignment-store";

interface AssignmentKvReader {
  get: AssignmentKv["get"];
}

export interface AssignmentSnapshotEnv {
  SPLITCH_PLATFORM_TARGET?: string;
  ASSIGNMENT_LEGACY_STATE?: string;
  ASSIGNMENTS_KV?: AssignmentKvReader;
}

const verifiedSnapshot = new WeakMap<AssignmentKvReader, string>();

export function assignmentSnapshotProofKey(state: string): string {
  return `assignment-legacy-proof:${state}`;
}

export async function assignmentSnapshotReady(env: AssignmentSnapshotEnv): Promise<boolean> {
  const state = env.ASSIGNMENT_LEGACY_STATE;
  const hosted =
    env.SPLITCH_PLATFORM_TARGET === "production" ||
    env.SPLITCH_PLATFORM_TARGET === "shared-preview";
  // Workerd fixtures and fresh local namespaces start empty.
  if (state === undefined) return !hosted;
  const kv = env.ASSIGNMENTS_KV;
  if (!kv || !/^ready:[a-f0-9]{64}$/u.test(state)) return false;
  if (verifiedSnapshot.get(kv) === state) return true;
  if ((await kv.get(assignmentSnapshotProofKey(state))) !== state) return false;
  verifiedSnapshot.set(kv, state);
  return true;
}

export function assignmentSnapshotPreparing(env: AssignmentSnapshotEnv): boolean {
  return env.ASSIGNMENT_LEGACY_STATE === "prepare";
}

export async function requireAssignmentSnapshot(env: AssignmentSnapshotEnv): Promise<void> {
  if (!(await assignmentSnapshotReady(env))) {
    throw new Error("Assignment legacy snapshot must be verified before authorizing a winner");
  }
}

export type AssignmentEntityAddress = Pick<
  HashedAssignmentPutInput,
  "appId" | "idType" | "targetingKeyHash"
>;

export function parseLegacyAssignmentEntity(value: unknown) {
  if (typeof value !== "object" || value === null)
    throw new Error("Expected legacy Assignment entity");
  const { appId, idType, targetingKeyHash, assignments } = value as Record<string, unknown>;
  if (
    typeof appId !== "string" ||
    !appId ||
    appId.includes(":") ||
    typeof idType !== "string" ||
    !idType ||
    idType.includes(":") ||
    typeof targetingKeyHash !== "string" ||
    !/^[^:]+:[a-f0-9]{64}$/u.test(targetingKeyHash)
  ) {
    throw new Error("Invalid legacy Assignment entity address");
  }
  return {
    appId,
    idType,
    targetingKeyHash,
    assignments: AssignmentStoreValueSchema.parse(assignments),
  };
}
