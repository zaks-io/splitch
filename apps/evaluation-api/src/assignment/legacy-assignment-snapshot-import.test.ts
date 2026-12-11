import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { prepareLegacyAssignmentSnapshot } from "./prepare-legacy-assignment-snapshot";
import {
  assignment,
  hash,
  makeSnapshot,
  namespaceId,
  proofKey,
  ready,
  row,
  startImport,
} from "./legacy-assignment-snapshot-import.test-fixture";

it("imports a manifest of 10,001 keys with bounded Workerd calls", async ({ onTestFinished }) => {
  const keys = 10_001;
  const rows = Array.from({ length: keys }, (_, index) => row("app", index));
  const chunks = Array.from({ length: Math.ceil(keys / 500) }, (_, index) =>
    rows.slice(index * 500, index * 500 + 500),
  );
  const snapshot = makeSnapshot(chunks);
  const worker = await startImport(snapshot);
  onTestFinished(() => worker.dispose());

  const loadSmallChunk = vi.fn();
  const getSmallInventory = vi.fn();
  await expect(
    prepareLegacyAssignmentSnapshot({
      manifest: snapshot.manifest,
      expectedManifestSha256: snapshot.digest,
      expectedNamespaceId: namespaceId,
      chunks: { [Symbol.asyncIterator]: loadSmallChunk },
      inventory: { idFromName: vi.fn(), get: getSmallInventory },
      proofKv: worker.kv,
    }),
  ).rejects.toThrow(/resumable/);
  expect(loadSmallChunk).not.toHaveBeenCalled();
  expect(getSmallInventory).not.toHaveBeenCalled();

  const first = await Promise.all([worker.advance(), worker.advance()]);
  expect(first.map(({ imported }) => imported).sort((a, b) => a - b)).toEqual([40, 80]);
  let imported = 80;
  const scanCalls = chunks.reduce((total, chunk) => total + Math.ceil(chunk.length / 40), 0);
  for (let step = 2; step < scanCalls; step += 1) {
    const result = await worker.advance();
    expect(result.imported - imported).toBeGreaterThan(0);
    expect(result.imported - imported).toBeLessThanOrEqual(40);
    expect(result.state).toBeNull();
    imported = result.imported;
  }
  expect(imported).toBe(keys);
  expect(await worker.kv.get(proofKey(snapshot))).toBeNull();
  const proof = await worker.advance();
  expect(proof.state).toBe(ready(snapshot));
  expect(await worker.kv.get(proofKey(snapshot))).toBe(ready(snapshot));
  await expect(worker.advance()).resolves.toEqual(proof);
}, 120_000);

it("restarts after a mid-slice interruption and replays only the incomplete slice", async () => {
  const snapshot = makeSnapshot([[row("app", 0)], [row("app", 1), row("app", 2)]]);
  await mkdir(".wrangler", { recursive: true });
  const persistence = await mkdtemp(join(process.cwd(), ".wrangler", "assignment-import-restart-"));
  const options = { persistence, useRealInventory: true, failHash: hash(2) };
  let worker = await startImport(snapshot, options);
  try {
    await expect(worker.advance()).resolves.toMatchObject({
      imported: 1,
      next: { chunk: 1, offset: 0 },
    });
    await expect(worker.advance()).rejects.toThrow(/HTTP 503/);
    expect(await worker.exportWinner("app", 1)).toEqual(assignment);
    expect(await worker.exportWinner("app", 2)).toEqual({});
    expect(await worker.kv.get(proofKey(snapshot))).toBeNull();
    await worker.dispose();

    worker = await startImport(snapshot, { ...options, seed: false });
    await expect(worker.advance()).resolves.toMatchObject({
      imported: 3,
      next: { chunk: 2, offset: 0 },
      state: null,
    });
    expect(await worker.exportWinner("app", 2)).toEqual(assignment);
    await expect(worker.advance()).resolves.toMatchObject({ imported: 3, state: ready(snapshot) });
  } finally {
    await worker.dispose();
    await rm(persistence, { recursive: true, force: true });
  }
});

it("scans past reversible fences and retries only slices that need privacy resolution", async ({
  onTestFinished,
}) => {
  const snapshot = makeSnapshot([
    [row("a-suppressed", 0)],
    [row("b-deleted", 0)],
    [row("c-active", 0)],
  ]);
  const worker = await startImport(snapshot, { useRealInventory: true });
  onTestFinished(() => worker.dispose());
  const { inventory } = worker;
  await inventory.beginDeletion("a-suppressed", "suppressed", 1_000);
  await inventory.beginDeletion("b-deleted", "deleted", 1_000);
  await inventory.markD1Deleted("b-deleted", "deleted", 1_000);
  await inventory.finalizeDeletion("b-deleted", "deleted", 1_000);

  await worker.advance();
  await worker.advance();
  const pending = await worker.advance();
  expect(pending).toMatchObject({ imported: 1, fenced: 2, retryRequired: 1, state: null });
  await expect(worker.advance()).resolves.toEqual(pending);
  expect(await worker.kv.get(proofKey(snapshot))).toBeNull();

  // Removing these source chunks exposes any accidental replay of completed slices.
  await worker.bucket.delete([
    `${snapshot.prefix}/chunks/1.json`,
    `${snapshot.prefix}/chunks/2.json`,
  ]);
  await inventory.cancelDeletion("a-suppressed", "suppressed");
  await expect(worker.advance()).resolves.toMatchObject({
    imported: 2,
    fenced: 1,
    retryRequired: 0,
    state: null,
  });
  await expect(worker.advance()).resolves.toMatchObject({
    imported: 2,
    fenced: 1,
    retryRequired: 0,
    state: ready(snapshot),
  });
  expect(await worker.exportWinner("a-suppressed", 0)).toEqual(assignment);
  expect(await worker.exportWinner("b-deleted", 0)).toEqual({});
});

it("revisits other retry slices while the first App stays suppressed", async ({
  onTestFinished,
}) => {
  const snapshot = makeSnapshot([[row("app-a", 0)], [row("app-b", 0)]]);
  const worker = await startImport(snapshot, { useRealInventory: true });
  onTestFinished(() => worker.dispose());
  await worker.inventory.beginDeletion("app-a", "a", 1_000);
  await worker.inventory.beginDeletion("app-b", "b", 1_000);
  await worker.advance();
  await expect(worker.advance()).resolves.toMatchObject({ retryRequired: 2 });
  await worker.inventory.cancelDeletion("app-b", "b");
  await expect(worker.advance()).resolves.toMatchObject({ retryRequired: 2 });
  await expect(worker.advance()).resolves.toMatchObject({
    imported: 1,
    retryRequired: 1,
    state: null,
  });
  await worker.inventory.cancelDeletion("app-a", "a");
  await expect(worker.advance()).resolves.toMatchObject({
    imported: 2,
    retryRequired: 0,
    state: null,
  });
  await expect(worker.advance()).resolves.toMatchObject({ state: ready(snapshot) });
});

it("rejects duplicate keys across invocations even if both chunks match the pin", async ({
  onTestFinished,
}) => {
  const snapshot = makeSnapshot([[row("app", 1)], [row("app", 1)]]);
  const worker = await startImport(snapshot);
  onTestFinished(() => worker.dispose());
  await worker.advance();
  await expect(worker.advance()).rejects.toThrow(/sorted and unique/);
  expect(await worker.kv.get(proofKey(snapshot))).toBeNull();
});

it("refuses changed chunks, manifest pins, namespaces, and winner acknowledgments", async ({
  onTestFinished,
}) => {
  const snapshot = makeSnapshot([[row("app", 0)], [row("app", 1)]]);
  const worker = await startImport(snapshot);
  onTestFinished(() => worker.dispose());
  await worker.advance();
  await worker.bucket.put(`${snapshot.prefix}/chunks/1.json`, JSON.stringify([row("app", 2)]));
  await expect(worker.advance()).rejects.toThrow(/chunk 1 does not match/);
  await worker.bucket.put(
    `${snapshot.prefix}/manifest.json`,
    JSON.stringify({ ...snapshot.manifest, chunks: [] }),
  );
  await expect(worker.advance()).rejects.toThrow(/does not match the approved source/);
  expect(await worker.kv.get(proofKey(snapshot))).toBeNull();

  const wrongNamespace = await startImport(snapshot, { expectedNamespaceId: "other-namespace" });
  onTestFinished(() => wrongNamespace.dispose());
  await expect(wrongNamespace.advance()).rejects.toThrow(/does not match the approved source/);
  const wrongReceipt = await startImport(snapshot, { badReceipt: true });
  onTestFinished(() => wrongReceipt.dispose());
  await expect(wrongReceipt.advance()).rejects.toThrow(/invalid proof/);
  expect(await wrongReceipt.kv.get(proofKey(snapshot))).toBeNull();
});
