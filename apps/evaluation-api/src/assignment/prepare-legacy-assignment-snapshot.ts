import { type AssignmentStoreValue, AssignmentStoreValueSchema } from "@splitch/contracts";
import {
  assignmentSnapshotProofKey,
  parseLegacyAssignmentEntity,
} from "./assignment-legacy-snapshot";
import { type AssignmentKv, parseAssignmentValue } from "./assignment-store";
import type { HoldoverWriteAppInventoryNamespace } from "./holdover-write-app-inventory";

export interface LegacyAssignmentSnapshotManifest {
  readonly namespaceId: string;
  readonly chunks: readonly { readonly sha256: string; readonly keyCount: number }[];
}

const MAX_KEYS_PER_CHUNK = 500;
const assignmentKeyPattern = /^assignment:([^:]+):([^:]+):([^:]+:[a-f0-9]{64})$/u;

/**
 * Run from a maintenance Worker bound to the destination App inventory. The digest
 * and manifest must come from the verified, frozen source inventory.
 */
export async function prepareLegacyAssignmentSnapshot(options: {
  manifest: LegacyAssignmentSnapshotManifest;
  expectedManifestSha256: string;
  expectedNamespaceId: string;
  chunks: AsyncIterable<string>;
  inventory: HoldoverWriteAppInventoryNamespace;
  proofKv: Pick<AssignmentKv, "put">;
}) {
  const { manifest, expectedManifestSha256, expectedNamespaceId, chunks, inventory } = options;
  const digest = await sha256(JSON.stringify(manifest));
  if (digest !== expectedManifestSha256 || manifest.namespaceId !== expectedNamespaceId) {
    throw new Error("Legacy Assignment snapshot manifest does not match the approved source");
  }
  let previousKey = "";
  const counts = { imported: 0, fenced: 0, retryRequired: 0 };
  for await (const entries of verifiedChunks(manifest, chunks)) {
    for (const [key, raw] of entries) {
      previousKey = requireSortedKey(key, previousKey);
      const result = await importKey(inventory, key, raw);
      counts[result.status] += 1;
      if (result.retryRequired) counts.retryRequired += 1;
    }
  }
  // A canceled deletion can expose the skipped legacy rows again.
  if (counts.retryRequired > 0) return { state: null, ...counts };
  const state = `ready:${digest}`;
  await options.proofKv.put(assignmentSnapshotProofKey(state), state);
  return { state, ...counts };
}

async function* verifiedChunks(
  manifest: LegacyAssignmentSnapshotManifest,
  chunks: AsyncIterable<string>,
) {
  let index = 0;
  for await (const chunk of chunks) {
    const expected = manifest.chunks[index];
    if (expected === undefined || (await sha256(chunk)) !== expected.sha256) {
      throw new Error(`Legacy Assignment snapshot chunk ${index} does not match the manifest`);
    }
    yield parseChunk(chunk, expected.keyCount);
    index += 1;
  }
  if (index !== manifest.chunks.length)
    throw new Error("Missing legacy Assignment snapshot chunks");
}

function requireSortedKey(key: string, previousKey: string): string {
  if (key <= previousKey)
    throw new Error("Legacy Assignment snapshot keys must be sorted and unique");
  return key;
}

function parseChunk(chunk: string, count: number): [string, string][] {
  const payload: unknown = JSON.parse(chunk);
  if (
    !Array.isArray(payload) ||
    payload.length !== count ||
    count > MAX_KEYS_PER_CHUNK ||
    !payload.every(
      (item) =>
        Array.isArray(item) &&
        item.length === 2 &&
        typeof item[0] === "string" &&
        typeof item[1] === "string",
    )
  ) {
    throw new Error("Invalid legacy Assignment snapshot chunk");
  }
  return payload;
}

async function importKey(inventory: HoldoverWriteAppInventoryNamespace, key: string, raw: string) {
  const match = assignmentKeyPattern.exec(key);
  if (!match) throw new Error("Invalid key in legacy Assignment snapshot");
  const entity = parseLegacyAssignmentEntity({
    appId: match[1],
    idType: match[2],
    targetingKeyHash: match[3],
    assignments: parseAssignmentValue(raw, key),
  });
  const response = await inventory
    .get(inventory.idFromName(entity.appId))
    .fetch("https://holdover-write-app-inventory.local/import-legacy", {
      method: "POST",
      body: JSON.stringify(entity),
    });
  if (!response.ok) throw new Error(`Legacy Assignment import returned HTTP ${response.status}`);
  const result = (await response.json()) as {
    status: unknown;
    assignments?: unknown;
    retryRequired?: unknown;
  };
  if (result.status === "fenced") {
    return { status: "fenced", retryRequired: result.retryRequired === true } as const;
  }
  if (
    result.status !== "imported" ||
    !sameWinners(AssignmentStoreValueSchema.parse(result.assignments), entity.assignments)
  ) {
    throw new Error("Legacy Assignment import returned an invalid proof");
  }
  return { status: "imported", retryRequired: false } as const;
}

function sameWinners(left: AssignmentStoreValue, right: AssignmentStoreValue): boolean {
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every(
      (id) => left[id]?.runId === right[id]?.runId && left[id]?.variant === right[id]?.variant,
    )
  );
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
