import {
  assignmentKey,
  assignmentWriterName,
  EXPOSURE_QUEUE_SHARD_COUNT,
  exposureQueueBinding,
  exposureQueueName,
} from "@splitch/contracts";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { hashedAssignmentIdentity } from "./assignment/assignment-store";
import { RecordingKv, StaticSaltStore } from "./assignment/assignment-store-test-fixtures";
import type { HoldoverWriteAppInventoryNamespace } from "./assignment/holdover-write-app-inventory";
import { DurableHoldoverWriteAppInventoryClient } from "./assignment/holdover-write-app-inventory-client";
import {
  type AssignmentWriterNamespace,
  KvAssignmentStore,
} from "./assignment/kv-assignment-store";
import { RecordingAssignmentStore } from "./evaluate/evaluate-path-test-fixtures";
import type { AssembledExposure } from "./evaluate/exposure-assembly";
import { EnvironmentSnapshotProvider } from "./provider/environment-snapshot-provider";
import { experimentConfigKV, flagConfigKV, runConfigKV } from "./provider/fixtures";
import { APP_ID, EXPERIMENT_ID, FLAG_KEY, makeSdkRouteHarness } from "./sdk-route-test-fixtures";

const IDENTITY = { appId: APP_ID, idType: "user", targetingKey: "user-1" };
const PRIOR_EXPOSURE_TIME = "2026-07-01T00:00:00Z";
type RouteOptions = NonNullable<Parameters<typeof makeSdkRouteHarness>[0]>;

type ReservedExposure = AssembledExposure & { reservedExposureAt: string };

export async function firstTouchWorker(options: {
  setup(runtime: Miniflare): void;
  beforeIngest?: (exposure: AssembledExposure) => Promise<void>;
  afterIngest?: (exposure: AssembledExposure) => Promise<void>;
  onAssignmentHop?: (path: string) => void;
  interruptDelivery?: () => boolean;
  routeOptions?: RouteOptions;
  extraFlagKeys?: readonly string[];
}) {
  const script = await writerBundle();
  const attempts: ReservedExposure[] = [];
  const accepted = new Map<string, ReservedExposure>();
  const runtime = new Miniflare({
    modules: true,
    script,
    compatibilityDate: "2026-07-30",
    kvNamespaces: { ASSIGNMENTS_KV: "assignments" },
    durableObjects: {
      ASSIGNMENT_STORE_WRITER: { className: "Writer" },
      HOLDOVER_WRITE_APP_INVENTORY: { className: "HoldoverWriteAppInventoryDurableObject" },
      HOLDOVER_WRITE_OUTBOX: { className: "HoldoverWriteOutboxDurableObject" },
    },
    queueProducers: Object.fromEntries(
      Array.from({ length: EXPOSURE_QUEUE_SHARD_COUNT }, (_, shard) => [
        exposureQueueBinding(shard),
        exposureQueueName("local", shard),
      ]),
    ),
    bindings: { SPLITCH_EVENT_INGEST_TOKEN: ["fixture", "ingest"].join("-") },
    serviceBindings: {
      EVENT_INGEST: async (request: Pick<Request, "url" | "json">) => {
        return observeAdmission(request, options, attempts, accepted);
      },
    },
  });
  options.setup(runtime);
  const writers = (await runtime.getDurableObjectNamespace(
    "ASSIGNMENT_STORE_WRITER",
  )) as unknown as AssignmentWriterNamespace;
  const inventory = (await runtime.getDurableObjectNamespace(
    "HOLDOVER_WRITE_APP_INVENTORY",
  )) as unknown as HoldoverWriteAppInventoryNamespace;
  const assignmentHops: string[] = [];
  const saltStore = options.routeOptions?.saltStore ?? new StaticSaltStore();
  const store = new KvAssignmentStore(
    new RecordingKv(),
    {
      idFromName: (name) => writers.idFromName(name),
      get: (id) => ({
        fetch(url, init) {
          const path = new URL(String(url)).pathname;
          assignmentHops.push(path);
          options.onAssignmentHop?.(path);
          if (path === "/deliver" && options.interruptDelivery?.()) {
            return Promise.reject(new Error("Worker interrupted after reservation"));
          }
          return writers.get(id).fetch(url, init);
        },
      }),
    },
    saltStore,
    undefined,
    {
      idFromName: (name) => inventory.idFromName(name),
      get: (id) => ({
        fetch(url, init) {
          const path = new URL(String(url)).pathname;
          assignmentHops.push(path);
          options.onAssignmentHop?.(path);
          return inventory.get(id).fetch(url, init);
        },
      }),
    },
  );
  const assignmentStore = Object.assign(new RecordingAssignmentStore(), {
    getAll: store.getAll.bind(store),
    getWinners: store.getWinners.bind(store),
    put: store.put.bind(store),
    putHashed: store.putHashed.bind(store),
  });

  const config = runSnapshots(options.extraFlagKeys);
  const harness = await makeSdkRouteHarness({
    liveRun: true,
    saltStore,
    assignmentStore,
    firstExposure: store,
    providerForRequest: () => config.snapshots.forRequest(() => {}),
    ...options.routeOptions,
  });
  const identity = await hashedAssignmentIdentity(saltStore, IDENTITY);
  const { targetingKeyHash } = identity;
  const writer: { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> } =
    writers.get(writers.idFromName(assignmentWriterName({ ...IDENTITY, targetingKeyHash })));
  const assignment = { ...IDENTITY, identityVersion: "v1", experimentId: EXPERIMENT_ID };
  return {
    ...harness,
    accepted,
    attempts,
    assignmentHops,
    appInventory: new DurableHoldoverWriteAppInventoryClient(inventory),
    targetingKeyHash,
    endRun: config.endRun,
    useRun: config.useRun,
    writer,
    winningAssignment: async () => {
      const response = await writer.fetch("https://assignment-store.local/export");
      const result = (await response.json()) as {
        assignments: Record<string, { runId: string; variant: string }>;
      };
      return result.assignments[EXPERIMENT_ID] ?? null;
    },
    seedWinner: () =>
      store.put({
        ...assignment,
        runId: "run-41",
        variant: "control",
        sourceCreatedAtMs: Date.parse(PRIOR_EXPOSURE_TIME),
      }),
    async projection() {
      const kv = await runtime.getKVNamespace("ASSIGNMENTS_KV");
      return kv.get(assignmentKey(APP_ID, "user", targetingKeyHash));
    },
  };
}

async function observeAdmission(
  request: Pick<Request, "url" | "json">,
  options: Parameters<typeof firstTouchWorker>[0],
  attempts: ReservedExposure[],
  accepted: Map<string, ReservedExposure>,
): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (path !== "/api/internal/exposure-admission" && path !== "/api/internal/reserved-exposures") {
    throw new Error("Pending Assignment must only deliver its Exposure");
  }
  const exposure = (await request.json()) as ReservedExposure;
  attempts.push(exposure);
  try {
    await options.beforeIngest?.(exposure);
    const key = exposure.dedupKey;
    const committed = accepted.get(key) ?? exposure;
    accepted.set(key, committed);
    await options.afterIngest?.(committed);
    if (path === "/api/internal/exposure-admission") {
      return Response.json({
        app_id: committed.appId,
        environment_id: committed.environmentId,
        run_id: committed.runId,
        experiment_id: committed.experimentId,
        id_type: committed.idType,
        entity_family_hash: committed.entityFamilyHash,
        variant: committed.variantName,
        type: committed.type,
        targeting_key_hash: committed.targetingKeyHash,
        event_id: committed.eventId,
        dedup_key: committed.dedupKey,
        exposure_at: committed.reservedExposureAt,
      });
    }
    return Response.json({
      ok: true,
      eventId: committed.eventId,
      runId: committed.runId,
      exposureAt: committed.reservedExposureAt,
    });
  } catch {
    return new Response(null, { status: 503 });
  }
}

function runSnapshots(extraFlagKeys: readonly string[] = []) {
  let activeRun = 42;
  let version = 1;
  let status: "running" | "ended" | "archived" = "running";
  const snapshots = new EnvironmentSnapshotProvider(
    { get: async () => null },
    {
      async ensureSubscribed(_appId, _environmentId, subscribed) {
        subscribed.onReconnect(version);
      },
      async readSnapshot(appId, environmentId, environmentVersion) {
        const configs = [FLAG_KEY, ...extraFlagKeys].map((key) =>
          currentConfig(key, activeRun, status),
        );
        return new TextEncoder().encode(
          JSON.stringify({
            schemaVersion: 1,
            appId,
            environmentId,
            environmentVersion,
            flags: configs.map((config) => config.flag),
            experiments: configs.map((config) => config.experiment),
            runs: configs.flatMap((config) => (config.run ? [config.run] : [])),
          }),
        ).buffer;
      },
    },
  );
  return {
    snapshots,
    endRun: (next: "ended" | "archived") => {
      status = next;
      version += 1;
    },
    useRun: (run: 41 | 42) => {
      activeRun = run;
      version += 1;
    },
  };
}

function currentConfig(key: string, activeRun: number, status: "running" | "ended" | "archived") {
  const experimentId = key === FLAG_KEY ? EXPERIMENT_ID : `exp-${key}`;
  const flagId = `flag-${key}`;
  const runId = key === FLAG_KEY ? `run-${activeRun}` : `run-${activeRun}-${key}`;
  return {
    flag: flagConfigKV({ key, id: flagId, experimentId }),
    experiment: experimentConfigKV({
      id: experimentId,
      flagId,
      status,
      liveRunId: status === "running" ? runId : null,
    }),
    run:
      status !== "running"
        ? null
        : {
            ...runConfigKV({
              id: runId,
              experimentId,
              allocation:
                activeRun === 41 ? { control: 100, treatment: 0 } : { control: 0, treatment: 100 },
              targetingRules: [],
            }),
            runNumber: activeRun - 40,
          },
  };
}

async function writerBundle() {
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        import { AssignmentStoreDurableObjectV2 } from "./src/assignment/assignment-store-do";
        export { HoldoverWriteAppInventoryDurableObject } from "./src/assignment/holdover-write-app-inventory-do";
        export { HoldoverWriteOutboxDurableObject } from "./src/assignment/holdover-write-outbox-do";
        export class Writer extends AssignmentStoreDurableObjectV2 {
          async fetch(request) {
            const path = new URL(request.url).pathname;
            if (path === "/__test/scheduled-alarm") {
              if (request.method === "PUT") await this.ctx.storage.setAlarm(await request.json());
              return Response.json(await this.ctx.storage.getAlarm());
            }
            if (path === "/__test/alarm") {
              await this.alarm();
              return new Response(null, { status: 204 });
            }
            return super.fetch(request);
          }
        }
        export default { fetch() { return new Response(null); } };
      `,
    },
    bundle: true,
    write: false,
    format: "esm",
    external: ["cloudflare:workers"],
  });
  return bundle.outputFiles[0]?.text;
}

export function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
