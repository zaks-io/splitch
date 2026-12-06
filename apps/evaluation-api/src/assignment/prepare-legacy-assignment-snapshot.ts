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

export interface LegacyAssignmentImportCounts {
  imported: number;
  fenced: number;
  retryRequired: number;
}

export const MAX_LEGACY_ASSIGNMENT_ROWS_PER_STEP = 40;
const MAX_KEYS_PER_CHUNK = 500;
const assignmentKeyPattern = /^assignment:([^:]+):([^:]+):([^:]+:[a-f0-9]{64})$/u;
const digestPattern = /^[a-f0-9]{64}$/u;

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
  /** Budget remaining after loading the manifest and authorizing the maintenance request. */
  remainingSubrequests?: number;
}) {
  const { manifest, expectedManifestSha256, expectedNamespaceId, chunks, inventory } = options;
  const digest = await verifyLegacyAssignmentManifest(
    manifest,
    expectedManifestSha256,
    expectedNamespaceId,
  );
  const remaining = options.remainingSubrequests ?? 10_000;
  if (!Number.isSafeInteger(remaining) || remaining < 1) {
    throw new Error("Invalid legacy Assignment snapshot subrequest budget");
  }
  // One source read per chunk, one inventory request per row, and the final proof write.
  const work = manifest.chunks.reduce((total, chunk) => total + chunk.keyCount + 1, 1);
  if (work > remaining) {
    throw new Error(
      "Use the resumable LegacyAssignmentSnapshotImport for this Assignment snapshot",
    );
  }
  let previousKey = "";
  const counts = { imported: 0, fenced: 0, retryRequired: 0 };
  let index = 0;
  for await (const chunk of chunks) {
    const rows = await verifyLegacyAssignmentChunk(manifest, index, chunk);
    const result = await importLegacyAssignmentRows(inventory, rows, previousKey);
    counts.imported += result.counts.imported;
    counts.fenced += result.counts.fenced;
    counts.retryRequired += result.counts.retryRequired;
    previousKey = result.previousKey;
    index += 1;
  }
  if (index !== manifest.chunks.length)
    throw new Error("Missing legacy Assignment snapshot chunks");
  // A canceled deletion can expose the skipped legacy rows again.
  if (counts.retryRequired > 0) return { state: null, ...counts };
  const state = await publishLegacyAssignmentProof(options.proofKv, digest);
  return { state, ...counts };
}

export async function publishLegacyAssignmentProof(
  proofKv: Pick<AssignmentKv, "put">,
  digest: string,
) {
  const state = `ready:${digest}`;
  await proofKv.put(assignmentSnapshotProofKey(state), state);
  return state;
}

export async function verifyLegacyAssignmentManifest(
  manifest: LegacyAssignmentSnapshotManifest,
  expectedManifestSha256: string,
  expectedNamespaceId: string,
) {
  const digest = await sha256(JSON.stringify(manifest));
  if (
    !expectedNamespaceId ||
    manifest?.namespaceId !== expectedNamespaceId ||
    digest !== expectedManifestSha256
  ) {
    throw new Error("Legacy Assignment snapshot manifest does not match the approved source");
  }
  if (!Array.isArray(manifest.chunks) || !manifest.chunks.every(validChunkDescriptor)) {
    throw new Error("Invalid legacy Assignment snapshot manifest chunks");
  }
  return digest;
}

function validChunkDescriptor(chunk: LegacyAssignmentSnapshotManifest["chunks"][number]) {
  return (
    typeof chunk?.sha256 === "string" &&
    digestPattern.test(chunk.sha256) &&
    Number.isInteger(chunk.keyCount) &&
    chunk.keyCount >= 0 &&
    chunk.keyCount <= MAX_KEYS_PER_CHUNK
  );
}

export async function verifyLegacyAssignmentChunk(
  manifest: LegacyAssignmentSnapshotManifest,
  index: number,
  chunk: string,
) {
  const expected = manifest.chunks[index];
  if (expected === undefined || (await sha256(chunk)) !== expected.sha256) {
    throw new Error(`Legacy Assignment snapshot chunk ${index} does not match the manifest`);
  }
  return parseChunk(chunk, expected.keyCount);
}

export async function importLegacyAssignmentRows(
  inventory: HoldoverWriteAppInventoryNamespace,
  rows: readonly [string, string][],
  previousKey: string,
) {
  const counts = { imported: 0, fenced: 0, retryRequired: 0 };
  for (const [key, raw] of rows) {
    if (key <= previousKey)
      throw new Error("Legacy Assignment snapshot keys must be sorted and unique");
    previousKey = key;
    const result = await importKey(inventory, key, raw);
    counts[result.status] += 1;
    if (result.retryRequired) counts.retryRequired += 1;
  }
  return { counts, previousKey };
}

function parseChunk(chunk: string, count: number): [string, string][] {
  const payload: unknown = JSON.parse(chunk);
  if (
    !Array.isArray(payload) ||
    payload.length !== count ||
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
  if (
    result.status === "fenced" &&
    (result.retryRequired === undefined || typeof result.retryRequired === "boolean")
  ) {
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
