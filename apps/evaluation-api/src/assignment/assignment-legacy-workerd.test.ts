import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { assignmentKey } from "@splitch/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { serializeAssignmentValue } from "./assignment-store";
import {
  appId,
  cutoff,
  exposure,
  idType,
  startAssignmentWorker,
  winner,
} from "./assignment-workerd-fixture";
import { prepareLegacyAssignmentSnapshot } from "./prepare-legacy-assignment-snapshot";

const hash = `local-v1:${"a".repeat(64)}`;
const earlier = { runId: "run-first", variant: "control" };
const namespaceId = "local-fixture";
let runtime: Awaited<ReturnType<typeof startAssignmentWorker>> | undefined;
let persistence: string | undefined;

afterEach(async () => {
  await runtime?.dispose();
  runtime = undefined;
  if (persistence) await rm(persistence, { recursive: true, force: true });
  persistence = undefined;
});

it("preserves a KV-only winner while a stale KV reader sees no value during sibling publication", async () => {
  const harness = await activateLegacySnapshot();
  await expect(harness.readWinners(hash, ["earlier"])).resolves.toEqual({ earlier });
  await harness.firstTouch(exposure(hash, "sibling"));
  await vi.waitFor(
    async () => {
      expect((await harness.projection(hash))?.data).toEqual({
        earlier,
        sibling: winner("sibling"),
      });
    },
    { timeout: 2_000 },
  );
});

it("returns the established KV-only winner for a conflicting confirmed put and reservation", async () => {
  const harness = await activateLegacySnapshot();
  await expect(harness.reserve(exposure(hash, "earlier"))).resolves.toMatchObject({
    assignment: earlier,
    owned: false,
    pending: false,
  });
  await expect(harness.legacyPut(hash, "earlier")).resolves.toEqual({
    status: "existing",
    assignment: earlier,
  });
  expect((await harness.projection(hash))?.data).toEqual({ earlier });
  await expect(harness.readWinners(hash, ["earlier"])).resolves.toEqual({ earlier });
  expect(harness.delivered).toBe(0);
});

it("keeps the source intact during preparation, refuses an unknown miss, and checks the complete snapshot", async () => {
  const preparing = await startPreparing();
  await expect(preparing.reserve(exposure(hash, "sibling"))).rejects.toThrow();
  expect((await preparing.projection(hash))?.data).toEqual({ earlier });
  await expect(prepare(preparing, "")).rejects.toThrow(/does not match the manifest/);
  await expect(preparing.exportWinners(hash)).resolves.toMatchObject({ assignments: {} });
  const proof = await prepare(preparing);
  expect(proof).toMatchObject({ imported: 1, fenced: 0 });
  expect(preparing.projectionAttempts).toEqual([]);
  expect((await preparing.projection(hash))?.data).toEqual({ earlier });
});

it("rejects a readiness setting before the matching snapshot proof exists", async () => {
  runtime = await startAssignmentWorker({
    legacyState: `ready:${"f".repeat(64)}`,
    staleAssignmentReads: true,
  });
  await runtime.seedLegacy(hash, { earlier });
  await expect(runtime.legacyPut(hash, "later")).rejects.toThrow(/503/);
  expect((await runtime.projection(hash))?.data).toEqual({ earlier });
});

it("withholds the readiness proof when a frozen snapshot conflicts with a durable winner", async () => {
  await mkdir(".wrangler", { recursive: true });
  persistence = await mkdtemp(join(process.cwd(), ".wrangler", "assignment-legacy-conflict-"));
  runtime = await startAssignmentWorker({}, persistence);
  await runtime.firstTouch(exposure(hash, "earlier"));
  await runtime.dispose();
  runtime = undefined;
  runtime = await startAssignmentWorker({ legacyState: "prepare" }, persistence);
  await runtime.seedLegacy(hash, { earlier });
  await expect(prepare(runtime)).rejects.toThrow();
  await expect(runtime.exportWinners(hash)).resolves.toMatchObject({
    assignments: { earlier: winner("earlier") },
  });
  expect((await runtime.projection(hash))?.data).toEqual({ earlier });
});

it("keeps an Entity cutoff authoritative over a later import of the same frozen snapshot", async () => {
  const preparing = await startPreparing();
  await prepare(preparing);
  await preparing.purge(hash, "/delete", { deleteBeforeTsMs: cutoff });
  expect(await prepare(preparing)).toMatchObject({ fenced: 1, imported: 0 });
  await expect(preparing.exportWinners(hash)).resolves.toMatchObject({ assignments: {} });
  expect(await preparing.projection(hash)).toBeNull();
});

it("fences snapshot addresses after App reset, including hashes absent from the writer inventory", async () => {
  const preparing = await startPreparing();
  const resetId = "delete-legacy-epochs";
  await preparing.inventory.beginDeletion(appId, resetId, cutoff);
  await preparing.inventory.completeIdentityReset(appId, resetId, "app-v2");
  expect(await prepare(preparing)).toMatchObject({ fenced: 1, imported: 0 });
  expect((await preparing.inventory.status(appId)).entities).toEqual([]);
  await expect(preparing.exportWinners(hash)).resolves.toMatchObject({ assignments: {} });
});

async function startPreparing() {
  await mkdir(".wrangler", { recursive: true });
  persistence = await mkdtemp(join(process.cwd(), ".wrangler", "assignment-legacy-"));
  runtime = await startAssignmentWorker(
    { legacyState: "prepare", staleAssignmentReads: true },
    persistence,
  );
  await runtime.seedLegacy(hash, { earlier });
  return runtime;
}

async function activateLegacySnapshot() {
  const preparing = await startPreparing();
  const proof = await prepare(preparing);
  await preparing.dispose();
  runtime = undefined;
  runtime = await startAssignmentWorker(
    { legacyState: proof.state, staleAssignmentReads: true },
    persistence,
  );
  return runtime;
}

function prepare(
  harness: Awaited<ReturnType<typeof startAssignmentWorker>>,
  suppliedChunk?: string,
) {
  const chunk = JSON.stringify([
    [assignmentKey(appId, idType, hash), serializeAssignmentValue({ earlier })],
  ]);
  const manifest = { namespaceId, chunks: [{ sha256: sha256(chunk), keyCount: 1 }] };
  return prepareLegacyAssignmentSnapshot({
    manifest,
    expectedManifestSha256: sha256(JSON.stringify(manifest)),
    expectedNamespaceId: namespaceId,
    chunks: (async function* () {
      yield suppliedChunk ?? chunk;
    })(),
    inventory: harness.inventoryNamespace,
    proofKv: harness.proofKv,
  });
}

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
