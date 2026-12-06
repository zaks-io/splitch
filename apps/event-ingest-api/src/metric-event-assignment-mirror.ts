import {
  type ActivationBindingKV,
  type AssignmentStoreValue,
  AssignmentStoreValueSchema,
  assignmentKey,
  kvEnvelope,
} from "@splitch/contracts";

const AssignmentEnvelope = kvEnvelope(AssignmentStoreValueSchema);
const MAX_KV_GET_KEYS = 100;

export interface RetainedAssignments {
  readonly assignments: AssignmentStoreValue;
  readonly targetingKeyHash: string;
}

export async function readAssignmentMirror(
  kv: KVNamespace,
  appId: string,
  idType: string,
  targetingKeyHashes: readonly string[],
): Promise<RetainedAssignments[]> {
  const addresses = targetingKeyHashes.map((targetingKeyHash) => ({
    targetingKeyHash,
    key: assignmentKey(appId, idType, targetingKeyHash),
  }));
  const reads: Promise<Map<string, string | null>>[] = [];
  for (let offset = 0; offset < addresses.length; offset += MAX_KV_GET_KEYS) {
    const keys = addresses.slice(offset, offset + MAX_KV_GET_KEYS).map(({ key }) => key);
    reads.push(kv.get(keys, "text"));
  }
  const values = new Map((await Promise.all(reads)).flatMap((batch) => [...batch]));
  return addresses.map(({ key, targetingKeyHash }) => {
    const raw = values.get(key);
    if (raw === undefined) throw new Error("Assignment KV bulk read omitted a key");
    return {
      targetingKeyHash,
      assignments: raw === null ? {} : AssignmentEnvelope.parse(JSON.parse(raw)).data,
    };
  });
}

// The older export includes pending reservations. Only published, unfenced winners prove an Exposure.
export function confirmedLegacyAssignments(
  mirror: AssignmentStoreValue,
  exported: { assignments: AssignmentStoreValue; tombstoned: boolean },
  bindings: readonly ActivationBindingKV[],
): AssignmentStoreValue | null {
  const confirmed: AssignmentStoreValue = {};
  for (const { experimentId, runId } of bindings) {
    const stored = exported.assignments[experimentId];
    const published = mirror[experimentId];
    const candidate = stored ?? (exported.tombstoned ? undefined : published);
    if (candidate?.runId !== runId) continue;
    if (
      exported.tombstoned ||
      published?.runId !== runId ||
      published.variant !== candidate.variant
    )
      return null;
    confirmed[experimentId] = published;
  }
  return confirmed;
}
