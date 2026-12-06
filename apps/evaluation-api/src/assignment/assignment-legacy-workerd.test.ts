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

it("batches requested confirmed Activation winners and reports the Entity cutoff", async () => {
  const harness = await activateLegacySnapshot();
  await harness.reserve(exposure(hash, "pending"));
  await harness.firstTouch(exposure(hash, "other"));
  const read = () => harness.readWinners(hash, ["earlier", "pending"], "/activation-winners");
  await expect(read()).resolves.toEqual({ assignments: { earlier }, tombstoned: false });
  await harness.purge(hash, "/delete", { deleteBeforeTsMs: cutoff });
  await expect(read()).resolves.toEqual({ assignments: {}, tombstoned: true });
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

it("settles a matching pending reservation from the confirmed snapshot without sending it", async () => {
  const input = exposure(hash, "earlier", "control", cutoff + 1);
  const snapshot = { earlier: winner("earlier", "control") };
  const ready = await startReadyWithPersistence();
  await ready.reserve(input);
  const preparing = await restartPreparing(snapshot);
  const proof = await prepare(preparing, undefined, snapshot);
  expect(proof).toMatchObject({ imported: 1, fenced: 0 });
  await preparing.runAlarm(hash);
  expect(await preparing.alarmTime(hash)).toBeNull();
  expect(preparing.delivered).toBe(0);
  expect(preparing.projectionAttempts).toEqual([]);
  await preparing.dispose();
  runtime = await startAssignmentWorker({ legacyState: requireState(proof) }, persistence);
  await expect(runtime.reserve(input)).resolves.toMatchObject({
    assignment: snapshot.earlier,
    pending: false,
    owned: false,
    receipt: null,
  });
  expect(runtime.delivered).toBe(0);
  await runtime.purge(hash, "/delete", { deleteBeforeTsMs: cutoff });
  await expect(runtime.exportWinners(hash)).resolves.toMatchObject({ assignments: {} });
});

it("holds a conflicting pending reservation and never sends it while preparing", async () => {
  const ready = await startReadyWithPersistence();
  await ready.reserve(exposure(hash, "earlier"));
  const preparing = await restartPreparing();
  await expect(prepare(preparing)).rejects.toThrow();
  await preparing.runAlarm(hash);
  expect(preparing.delivered).toBe(0);
  expect(preparing.projectionAttempts).toEqual([]);
  await preparing.purge(hash, "/delete", { deleteBeforeTsMs: cutoff });
  expect(await prepare(preparing)).toMatchObject({ fenced: 1, imported: 0 });
  expect(await preparing.projection(hash)).toBeNull();
});

it("retains a pending reservation absent from the snapshot and delivers it after readiness", async () => {
  const input = exposure(hash, "sibling");
  const ready = await startReadyWithPersistence();
  await ready.reserve(input);
  const preparing = await restartPreparing();
  const proof = await prepare(preparing);
  await preparing.runAlarm(hash);
  expect(preparing.delivered).toBe(0);
  await preparing.dispose();
  runtime = await startAssignmentWorker({ legacyState: requireState(proof) }, persistence);
  const active = runtime;
  await active.runAlarm(hash);
  await expect(active.reserve(input)).resolves.toMatchObject({ pending: false, owned: true });
  expect(active.delivered).toBe(1);
  expect((await active.projection(hash))?.data).toEqual({ earlier, sibling: winner("sibling") });
});

it("backs off a dirty projection during preparation and resumes after readiness", async () => {
  const ready = await startReadyWithPersistence({ failPut: () => true });
  await ready.firstTouch(exposure(hash, "sibling"));
  const preparing = await restartPreparing();
  await preparing.runAlarm(hash);
  expect(await preparing.alarmTime(hash)).toBeGreaterThan(Date.now() + 30_000);
  expect(preparing.projectionAttempts).toEqual([]);
  const proof = await prepare(preparing);
  await preparing.dispose();
  runtime = await startAssignmentWorker({ legacyState: requireState(proof) }, persistence);
  await vi.waitFor(
    async () => {
      await runtime?.runAlarm(hash);
      expect((await runtime?.projection(hash))?.data).toEqual({
        earlier,
        sibling: winner("sibling"),
      });
    },
    { timeout: 2_000 },
  );
  expect(runtime.delivered).toBe(0);
});

it("reports a suppressed App as fenced on retries and imports it after cancellation", async () => {
  const preparing = await startPreparing();
  const generation = "pending-delete";
  await preparing.inventory.beginDeletion(appId, generation, cutoff);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    expect(await prepare(preparing)).toMatchObject({
      fenced: 1,
      imported: 0,
      retryRequired: 1,
      state: null,
    });
  }
  expect((await preparing.proofKv.list({ prefix: "assignment-legacy-proof:" })).keys).toEqual([]);
  await expect(preparing.exportWinners(hash)).resolves.toMatchObject({ assignments: {} });
  await preparing.inventory.cancelDeletion(appId, generation);
  expect(await prepare(preparing)).toMatchObject({ fenced: 0, imported: 1 });
  await expect(preparing.exportWinners(hash)).resolves.toMatchObject({ assignments: { earlier } });
});

it("reports a deleted App as durably fenced across snapshot retries", async () => {
  const preparing = await startPreparing();
  const generation = "completed-delete";
  await preparing.inventory.beginDeletion(appId, generation, cutoff);
  await preparing.inventory.markD1Deleted(appId, generation, cutoff);
  await preparing.inventory.finalizeDeletion(appId, generation, cutoff);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const proof = await prepare(preparing);
    expect(proof).toMatchObject({ fenced: 1, imported: 0 });
    expect(requireState(proof)).toMatch(/^ready:/u);
  }
  expect((await preparing.inventory.status(appId)).entities).toEqual([]);
});

it("honors a completed App deletion from before the durable saga existed", async () => {
  const preparing = await startPreparing();
  await preparing.inventoryStub.fetch("https://inventory/__test/legacy-deleted");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const proof = await prepare(preparing);
    expect(proof).toMatchObject({ fenced: 1, imported: 0, retryRequired: 0 });
    expect(requireState(proof)).toMatch(/^ready:/u);
  }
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

async function startReadyWithPersistence(probe?: Parameters<typeof startAssignmentWorker>[0]) {
  await mkdir(".wrangler", { recursive: true });
  persistence = await mkdtemp(join(process.cwd(), ".wrangler", "assignment-legacy-resume-"));
  runtime = await startAssignmentWorker(probe, persistence);
  return runtime;
}

async function restartPreparing(snapshot = { earlier }) {
  await runtime?.dispose();
  runtime = await startAssignmentWorker({ legacyState: "prepare" }, persistence);
  await runtime.seedLegacy(hash, snapshot);
  return runtime;
}

function requireState(proof: { state: string | null }) {
  if (proof.state === null) throw new Error("Expected a ready snapshot");
  return proof.state;
}

async function activateLegacySnapshot() {
  const preparing = await startPreparing();
  const proof = await prepare(preparing);
  await preparing.dispose();
  runtime = undefined;
  runtime = await startAssignmentWorker(
    { legacyState: requireState(proof), staleAssignmentReads: true },
    persistence,
  );
  return runtime;
}

function prepare(
  harness: Awaited<ReturnType<typeof startAssignmentWorker>>,
  suppliedChunk?: string,
  snapshot = { earlier },
) {
  const chunk = JSON.stringify([
    [assignmentKey(appId, idType, hash), serializeAssignmentValue(snapshot)],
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
