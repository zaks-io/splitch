import { createHash } from "node:crypto";
import { assignmentKey, assignmentWriterName } from "@splitch/contracts";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { assignmentSnapshotProofKey } from "./assignment-legacy-snapshot";
import { serializeAssignmentValue } from "./assignment-store";
import type { HoldoverWriteAppInventoryNamespace } from "./holdover-write-app-inventory";
import { DurableHoldoverWriteAppInventoryClient } from "./holdover-write-app-inventory-client";
import type { LegacyAssignmentSnapshotImport } from "./legacy-assignment-snapshot-import";

export const namespaceId = "snapshot-fixture";
const winner = { runId: "run-1", variant: "control" };
export const assignment = { experiment: winner };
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

interface ImportOptions {
  persistence?: string;
  useRealInventory?: boolean;
  failHash?: string;
  expectedNamespaceId?: string;
  badReceipt?: boolean;
  seed?: boolean;
}

type Bucket = Awaited<ReturnType<Miniflare["getR2Bucket"]>>;

interface ImportHarness {
  dispose: () => Promise<void>;
  inventory: DurableHoldoverWriteAppInventoryClient;
  bucket: Bucket;
  kv: Awaited<ReturnType<Miniflare["getKVNamespace"]>>;
  advance: () => Promise<{ imported: number; state: string | null }>;
  exportWinner: (appId: string, index: number) => Promise<unknown>;
}

export async function startImport(
  snapshot: ReturnType<typeof makeSnapshot>,
  options: ImportOptions = {},
): Promise<ImportHarness> {
  const bundle = (await script).outputFiles[0];
  if (bundle === undefined) throw new Error("Missing snapshot import Workerd fixture");
  const workerd = new Miniflare(
    convertV4MiniflareOptions({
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
      resourcePersistencePath: options.persistence,
    }),
  );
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

async function seedSnapshot(bucket: Bucket, snapshot: ReturnType<typeof makeSnapshot>) {
  await bucket.put(`${snapshot.prefix}/manifest.json`, JSON.stringify(snapshot.manifest));
  for (const [index, chunk] of snapshot.chunks.entries()) {
    await bucket.put(`${snapshot.prefix}/chunks/${index}.json`, chunk);
  }
}

export function makeSnapshot(source: [string, string][][]) {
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

export function row(appId: string, index: number): [string, string] {
  return [assignmentKey(appId, idType, hash(index)), rawValue];
}

export function hash(index: number) {
  return `local-v1:${index.toString(16).padStart(64, "0")}`;
}

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export function ready(snapshot: ReturnType<typeof makeSnapshot>) {
  return `ready:${snapshot.digest}`;
}

export function proofKey(snapshot: ReturnType<typeof makeSnapshot>) {
  return assignmentSnapshotProofKey(ready(snapshot));
}
