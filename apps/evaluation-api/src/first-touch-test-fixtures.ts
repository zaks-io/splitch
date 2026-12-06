import { assignmentKey, assignmentWriterName } from "@splitch/contracts";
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
import type { EvaluationUsageEvent } from "./evaluation-usage-sink";
import { EnvironmentSnapshotProvider } from "./provider/environment-snapshot-provider";
import { experimentConfigKV, flagConfigKV, runConfigKV } from "./provider/fixtures";
import { APP_ID, EXPERIMENT_ID, makeSdkRouteHarness } from "./sdk-route-test-fixtures";

const IDENTITY = { appId: APP_ID, idType: "user", targetingKey: "user-1" };
const PRIOR_EXPOSURE_TIME = "2026-07-01T00:00:00Z";
type RouteOptions = NonNullable<Parameters<typeof makeSdkRouteHarness>[0]>;

interface IngestRequest extends Partial<EvaluationUsageEvent> {
  exposures?: ReservedExposure[];
}
type ReservedExposure = AssembledExposure & { reservedExposureAt: string };

export async function firstTouchWorker(options: {
  setup(runtime: Miniflare): void;
  beforeIngest?: (exposure: AssembledExposure) => Promise<void>;
  afterIngest?: (exposure: AssembledExposure) => Promise<void>;
  onAssignmentHop?: (path: string) => void;
  interruptDelivery?: () => boolean;
  routeOptions?: RouteOptions;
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
    bindings: { SPLITCH_EVENT_INGEST_TOKEN: ["fixture", "ingest"].join("-") },
    serviceBindings: {
      EVENT_INGEST: async (request: Pick<Request, "url" | "json">) => {
        const combined =
          new URL(request.url).pathname === "/api/internal/reserved-evaluation-commits";
        const body = (await request.json()) as ReservedExposure & IngestRequest;
        const exposure = combined ? body.exposures?.[0] : body;
        if (exposure === undefined) throw new Error("Expected a reserved Exposure");
        attempts.push(exposure);
        try {
          await options.beforeIngest?.(exposure);
          const key = combined ? String(body.idempotencyKey) : exposure.dedupKey;
          const committed = accepted.get(key) ?? exposure;
          accepted.set(key, committed);
          await options.afterIngest?.(committed);
          return ingestAcknowledgment(combined, committed);
        } catch {
          return new Response(null, { status: 503 });
        }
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
  const saltStore = new StaticSaltStore();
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
    getWinner: store.getWinner.bind(store),
    put: store.put.bind(store),
    putHashed: store.putHashed.bind(store),
  });

  let activeRun = 42;
  const snapshots = new EnvironmentSnapshotProvider(
    { get: async () => null },
    {
      async ensureSubscribed(_appId, _environmentId, subscribed) {
        subscribed.onReconnect(activeRun);
      },
      async readSnapshot(appId, environmentId, version) {
        const payload = {
          schemaVersion: 1,
          environmentVersion: version,
          appId,
          environmentId,
          flags: [flagConfigKV()],
          experiments: [experimentConfigKV({ liveRunId: `run-${version}` })],
          runs: [
            {
              ...runConfigKV({
                id: `run-${version}`,
                allocation:
                  version === 41 ? { control: 100, treatment: 0 } : { control: 0, treatment: 100 },
                targetingRules: [],
              }),
              runNumber: version - 40,
            },
          ],
        };
        return new TextEncoder().encode(JSON.stringify(payload)).buffer;
      },
    },
  );
  const harness = await makeSdkRouteHarness({
    liveRun: true,
    saltStore,
    assignmentStore,
    firstExposure: store,
    providerForRequest: () => snapshots.forRequest(() => {}),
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
    useRun: (run: 41 | 42) => {
      activeRun = run;
    },
    writer,
    winningAssignment: () => store.getWinner(assignment),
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

function ingestAcknowledgment(combined: boolean, exposure: ReservedExposure): Response {
  return Response.json(
    combined
      ? {
          ok: true,
          exposures: [{ dedupKey: exposure.dedupKey, exposureAt: exposure.reservedExposureAt }],
        }
      : {
          ok: true,
          eventId: exposure.eventId,
          runId: exposure.runId,
          exposureAt: exposure.reservedExposureAt,
        },
  );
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
            if (new URL(request.url).pathname === "/__test/alarm") {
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
