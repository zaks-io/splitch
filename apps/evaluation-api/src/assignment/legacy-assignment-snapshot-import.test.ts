import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { assignmentKey, assignmentWriterName } from "@splitch/contracts";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { expect, it, vi } from "vitest";
import { assignmentSnapshotProofKey } from "./assignment-legacy-snapshot";
import { serializeAssignmentValue } from "./assignment-store";
import type { HoldoverWriteAppInventoryNamespace } from "./holdover-write-app-inventory";
import { DurableHoldoverWriteAppInventoryClient } from "./holdover-write-app-inventory-client";
import type { LegacyAssignmentSnapshotImport } from "./legacy-assignment-snapshot-import";
import { prepareLegacyAssignmentSnapshot } from "./prepare-legacy-assignment-snapshot";

const namespaceId = "snapshot-fixture";
const winner = { runId: "run-1", variant: "control" };
const assignment = { experiment: winner };
const rawValue = serializeAssignmentValue(assignment);
const idType = "user";

const script = build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
      import { DurableObject } from "cloudflare:workers";
      import { HoldoverWriteAppInventoryDurableObject } from "./src/assignment/holdover-write-app-inventory-do";
      export { AssignmentStoreDurableObjectV2 } from "./src/assignment/assignment-store-do";
      export { LegacyAssignmentSnapshotImport } from "./src/assignment/legacy-assignment-snapshot-import";
      export class Inventory extends HoldoverWriteAppInventoryDurableObject {
        async fetch(request) {
          if (this.env.FAIL_HASH && new URL(request.url).pathname === "/import-legacy") {
            const entity = await request.clone().json();
            if (entity.targetingKeyHash === this.env.FAIL_HASH && !await this.ctx.storage.get("interrupted")) {
              await this.ctx.storage.put("interrupted", true);
              return new Response(null, { status: 503 });
            }
          }
          return super.fetch(request);
        }
      }
      export class ReceiptInventory extends DurableObject {
        async fetch(request) {
          const { assignments } = await request.json();
          if (this.env.BAD_RECEIPT) return Response.json({ status: "imported", assignments: {} });
          return Response.json({ status: "imported", assignments });
        }
      }
      export default {};
    `,
  },
  bundle: true,
  write: false,
  format: "esm",
  external: ["cloudflare:workers"],
});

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

interface ImportOptions {
  persistence?: string;
  useRealInventory?: boolean;
  failHash?: string;
  expectedNamespaceId?: string;
  badReceipt?: boolean;
  seed?: boolean;
}

async function startImport(snapshot: ReturnType<typeof makeSnapshot>, options: ImportOptions = {}) {
  const bundle = (await script).outputFiles[0];
  if (bundle === undefined) throw new Error("Missing snapshot import Workerd fixture");
  const workerd = new Miniflare({
    modules: true,
    script: bundle.text,
    compatibilityDate: "2026-07-30",
    kvNamespaces: { ASSIGNMENTS_KV: "assignments" },
    r2Buckets: { ASSIGNMENT_SNAPSHOT_SOURCE: "source" },
    bindings: {
      ASSIGNMENT_SNAPSHOT_MANIFEST_SHA256: snapshot.digest,
      ASSIGNMENT_SNAPSHOT_NAMESPACE_ID: options.expectedNamespaceId ?? namespaceId,
      FAIL_HASH: options.failHash ?? "",
      BAD_RECEIPT: options.badReceipt ?? false,
      ASSIGNMENT_LEGACY_STATE: "prepare",
    },
    durableObjects: {
      IMPORT: "LegacyAssignmentSnapshotImport",
      ASSIGNMENT_STORE_WRITER: "AssignmentStoreDurableObjectV2",
      HOLDOVER_WRITE_APP_INVENTORY: options.useRealInventory ? "Inventory" : "ReceiptInventory",
    },
    ...(options.persistence && {
      durableObjectsPersist: join(options.persistence, "do"),
      kvPersist: join(options.persistence, "kv"),
      r2Persist: join(options.persistence, "r2"),
    }),
  });
  const bucket = await workerd.getR2Bucket("ASSIGNMENT_SNAPSHOT_SOURCE");
  if (options.seed !== false) await seedSnapshot(bucket, snapshot);
  const kv = await workerd.getKVNamespace("ASSIGNMENTS_KV");
  const imports = (await workerd.getDurableObjectNamespace(
    "IMPORT",
  )) as unknown as DurableObjectNamespace<LegacyAssignmentSnapshotImport>;
  const importer = imports.get(imports.idFromName(snapshot.digest));
  const writers = await workerd.getDurableObjectNamespace("ASSIGNMENT_STORE_WRITER");
  const inventory = new DurableHoldoverWriteAppInventoryClient(
    (await workerd.getDurableObjectNamespace(
      "HOLDOVER_WRITE_APP_INVENTORY",
    )) as unknown as HoldoverWriteAppInventoryNamespace,
  );
  return {
    dispose: () => workerd.dispose(),
    inventory,
    bucket,
    kv,
    async advance() {
      const response = await importer.fetch("https://importer/advance", { method: "POST" });
      return (await response.json()) as { imported: number; state: string | null };
    },
    async exportWinner(appId: string, index: number) {
      const name = assignmentWriterName({ appId, idType, targetingKeyHash: hash(index) });
      const response = await writers.get(writers.idFromName(name)).fetch("https://writer/export");
      const result = (await response.json()) as { assignments: unknown };
      return result.assignments;
    },
  };
}

async function seedSnapshot(
  bucket: Awaited<ReturnType<Miniflare["getR2Bucket"]>>,
  snapshot: ReturnType<typeof makeSnapshot>,
) {
  await bucket.put(`${snapshot.prefix}/manifest.json`, JSON.stringify(snapshot.manifest));
  for (const [index, chunk] of snapshot.chunks.entries()) {
    await bucket.put(`${snapshot.prefix}/chunks/${index}.json`, chunk);
  }
}

function makeSnapshot(source: [string, string][][]) {
  const chunks = source.map((rows) => JSON.stringify(rows));
  const manifest = {
    namespaceId,
    chunks: chunks.map((chunk, index) => ({
      sha256: sha256(chunk),
      keyCount: source[index]?.length ?? 0,
    })),
  };
  const digest = sha256(JSON.stringify(manifest));
  return { chunks, manifest, digest, prefix: `legacy-assignments/${digest}` };
}

function row(appId: string, index: number): [string, string] {
  return [assignmentKey(appId, idType, hash(index)), rawValue];
}

function hash(index: number) {
  return `local-v1:${index.toString(16).padStart(64, "0")}`;
}

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function ready(snapshot: ReturnType<typeof makeSnapshot>) {
  return `ready:${snapshot.digest}`;
}

function proofKey(snapshot: ReturnType<typeof makeSnapshot>) {
  return assignmentSnapshotProofKey(ready(snapshot));
}
