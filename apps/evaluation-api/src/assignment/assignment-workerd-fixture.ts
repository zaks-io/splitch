import { type AssignmentStoreValue, assignmentKey, assignmentWriterName } from "@splitch/contracts";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { assignmentSnapshotProofKey } from "./assignment-legacy-snapshot";
import { serializeAssignmentValue } from "./assignment-store";
import { type FirstExposureInput, parseFirstExposureReservation } from "./first-exposure";
import type { HoldoverWriteAppInventoryNamespace } from "./holdover-write-app-inventory";
import { DurableHoldoverWriteAppInventoryClient } from "./holdover-write-app-inventory-client";

export const appId = "app-scale";
export const idType = "user";
export const cutoff = 1_000;

type Reservation = ReturnType<typeof parseFirstExposureReservation>;
type Probe = {
  staleAssignmentReads?: boolean;
  legacyState?: string;
  beforeReserve?: () => Promise<void>;
  beforePut?: () => Promise<void>;
  onFreezeQueued?: () => void;
  failPut?: (attempt: number) => boolean;
  failProofRead?: boolean;
  failFirstDelete?: boolean;
};

const script = build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
      import { AssignmentStoreDurableObjectV2 } from "./src/assignment/assignment-store-do";
      import { HoldoverWriteAppInventoryDurableObject } from "./src/assignment/holdover-write-app-inventory-do";
      export class Inventory extends HoldoverWriteAppInventoryDurableObject {
        async fetch(request) {
          if (new URL(request.url).pathname === "/__test/legacy-deleted") {
            await this.ctx.storage.put("deletionComplete", true);
            return new Response(null, { status: 204 });
          }
          const response = super.fetch(request);
          if (new URL(request.url).pathname === "/begin-deletion") {
            await this.env.PROBE.fetch("https://probe/freeze-queued");
          }
          return response;
        }
      }
      export { HoldoverWriteOutboxDurableObject } from "./src/assignment/holdover-write-outbox-do";
      export class Writer extends AssignmentStoreDurableObjectV2 {
        constructor(ctx, env) {
          const kv = env.ASSIGNMENTS_KV;
          let failDelete = env.FAIL_FIRST_DELETE;
          super(ctx, { ...env, ASSIGNMENTS_KV: {
            async get(key) {
              if (env.FAIL_PROOF_READ && key.startsWith("assignment-legacy-proof:")) throw new Error("Test readiness read failed");
              if (env.STALE_ASSIGNMENT_READS && key.startsWith("assignment:")) return null;
              return kv.get(key);
            },
            async delete(key) {
              if (failDelete) {
                failDelete = false;
                throw new Error("Test KV deletion failed");
              }
              return kv.delete(key);
            },
            async put(key, value) {
              const response = await env.PROBE.fetch("https://probe/put", {
                method: "POST", body: JSON.stringify({ at: Date.now() }),
              });
              if (!response.ok) throw new Error("Test KV write failed");
              await kv.put(key, value);
            },
          }});
        }
        async fetch(request) {
          const path = new URL(request.url).pathname;
          if (path === "/reserve") await this.env.PROBE.fetch("https://probe/reserve");
          if (path === "/__test/alarm") {
            await this.alarm();
            return new Response(null, { status: 204 });
          }
          if (path === "/__test/alarm-time") return Response.json(await this.ctx.storage.getAlarm());
          return super.fetch(request);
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

export async function startAssignmentWorker(probe: Probe = {}, persistAt?: string) {
  const fixtureState = `ready:${"0".repeat(64)}`;
  const projectionAttempts: number[] = [];
  let delivered = 0;
  const output = (await script).outputFiles[0];
  if (output === undefined) throw new Error("Missing workerd fixture bundle");
  const worker = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: output.text,
      compatibilityDate: "2026-07-30",
      kvNamespaces: { ASSIGNMENTS_KV: "assignments" },
      resourcePersistencePath: persistAt,
      durableObjects: {
        ASSIGNMENT_STORE_WRITER: { className: "Writer" },
        HOLDOVER_WRITE_APP_INVENTORY: { className: "Inventory" },
        HOLDOVER_WRITE_OUTBOX: { className: "HoldoverWriteOutboxDurableObject" },
      },
      bindings: {
        SPLITCH_EVENT_INGEST_TOKEN: ["fixture", "ingest"].join("-"),
        FAIL_PROOF_READ: probe.failProofRead ?? false,
        FAIL_FIRST_DELETE: probe.failFirstDelete ?? false,
        STALE_ASSIGNMENT_READS: probe.staleAssignmentReads ?? false,
        ASSIGNMENT_LEGACY_STATE: probe.legacyState ?? fixtureState,
      },
      serviceBindings: {
        PROBE: async (request: Pick<Request, "url" | "json">) => {
          const path = new URL(request.url).pathname;
          if (path === "/reserve") await probe.beforeReserve?.();
          if (path === "/freeze-queued") probe.onFreezeQueued?.();
          if (path === "/put") {
            const { at } = (await request.json()) as { at: number };
            projectionAttempts.push(at);
            await probe.beforePut?.();
            if (probe.failPut?.(projectionAttempts.length))
              return new Response(null, { status: 503 });
          }
          return new Response(null, { status: 204 });
        },
        EVENT_INGEST: async (request: Pick<Request, "json">) => {
          const input = (await request.json()) as {
            runId: string;
            eventId: string;
            reservedExposureAt: string;
          };
          delivered += 1;
          return Response.json({
            ok: true,
            eventId: input.eventId,
            runId: input.runId,
            exposureAt: input.reservedExposureAt,
          });
        },
      },
    }),
  );
  const writers = await worker.getDurableObjectNamespace("ASSIGNMENT_STORE_WRITER");
  const inventories = await worker.getDurableObjectNamespace("HOLDOVER_WRITE_APP_INVENTORY");
  const inventory = new DurableHoldoverWriteAppInventoryClient(
    inventories as unknown as HoldoverWriteAppInventoryNamespace,
  );
  const inventoryStub = inventories.get(inventories.idFromName(appId));
  const kv = await worker.getKVNamespace("ASSIGNMENTS_KV");
  if (probe.legacyState === undefined)
    await kv.put(assignmentSnapshotProofKey(fixtureState), fixtureState);
  function writer(hash: string) {
    return writers.get(
      writers.idFromName(assignmentWriterName({ appId, idType, targetingKeyHash: hash })),
    );
  }
  async function reserve(input: FirstExposureInput) {
    return parseFirstExposureReservation(await inventory.reserveAssignment(appId, input));
  }
  async function deliver(input: FirstExposureInput, reservation: Reservation) {
    if (reservation.status !== "reserved") throw new Error("Expected an admitted reservation");
    if (!reservation.pending) return reservation.assignment;
    const { experimentId, targetingKeyHash } = input.delivery.exposure;
    return responseJson(
      await writer(targetingKeyHash).fetch(
        "https://writer/deliver",
        jsonPost({ experimentId, receipt: reservation.receipt }),
      ),
    );
  }
  return {
    dispose: () => worker.dispose(),
    inventory,
    inventoryStub,
    proofKv: kv,
    inventoryNamespace: inventories as unknown as HoldoverWriteAppInventoryNamespace,
    reserve,
    deliver,
    seedLegacy: (hash: string, value: AssignmentStoreValue) =>
      kv.put(assignmentKey(appId, idType, hash), serializeAssignmentValue(value)),
    legacyPut: (hash: string, experimentId: string) =>
      inventory.putAssignment({
        appId,
        idType,
        targetingKeyHash: hash,
        identityVersion: hash.split(":")[0] ?? "",
        experimentId,
        runId: "run-later",
        variant: "treatment",
        sourceCreatedAtMs: cutoff + 1,
      }),
    firstTouch: async (input: FirstExposureInput) => deliver(input, await reserve(input)),
    projectionAttempts,
    get delivered() {
      return delivered;
    },
    projection: (hash: string) =>
      kv.get(assignmentKey(appId, idType, hash), "json") as Promise<{
        data: Record<string, unknown>;
      } | null>,
    async readWinners(hash: string, experimentIds: string[], route = "/winners") {
      const request = jsonPost({ identityVersion: hash.split(":")[0], experimentIds });
      return responseJson(await writer(hash).fetch(`https://writer${route}`, request));
    },
    exportWinners: (hash: string) =>
      writer(hash).fetch("https://writer/export").then(responseJson) as Promise<{
        assignments: Record<string, unknown>;
      }>,
    runAlarm: (hash: string) => writer(hash).fetch("https://writer/__test/alarm"),
    alarmTime: (hash: string) =>
      writer(hash).fetch("https://writer/__test/alarm-time").then(responseJson),
    async purge(hash: string, route: string, body: object) {
      return responseJson(
        await writer(hash).fetch(
          `https://writer${route}`,
          jsonPost({
            appId,
            idType,
            targetingKeyHash: hash,
            ...body,
          }),
        ),
      );
    },
  };
}

async function responseJson(response: { ok: boolean; status: number; text(): Promise<string> }) {
  const body = await response.text();
  if (!response.ok) throw new Error(`Worker returned ${response.status} ${body}`);
  return JSON.parse(body) as unknown;
}

function jsonPost(body: unknown) {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

export function winner(experimentId: string, variant = "treatment") {
  return { runId: `run-${experimentId}-${variant}`, variant };
}

export function exposure(
  hash: string,
  experimentId = "primary",
  variant = "treatment",
  sourceCreatedAtMs = cutoff,
): FirstExposureInput {
  const eventId = `${hash}-${experimentId}-${variant}`;
  const at = new Date(sourceCreatedAtMs).toISOString();
  return {
    sourceCreatedAtMs,
    delivery: {
      exposure: {
        type: "exposure",
        appId,
        environmentId: "env-scale",
        experimentId,
        runId: winner(experimentId, variant).runId,
        idType,
        targetingKeyHash: hash,
        entityFamilyHash: "family",
        variantName: variant,
        eventId,
        dedupKey: eventId,
        exposureAt: at,
        serverReceivedAt: at,
        sourceId: "test",
        counterfactual: false,
        isHoldover: false,
      },
    },
  };
}
