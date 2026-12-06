import {
  apiKeyCacheKey,
  clientKeyCacheKey,
  configSnapshotKey,
  EXPOSURE_QUEUE_SHARD_COUNT,
  experimentConfigKey,
  exposureQueueBinding,
  exposureQueueName,
  flagConfigKey,
  runConfigKey,
} from "@splitch/contracts";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import {
  API_KEY,
  APP_ID,
  CLIENT_KEY,
  ENVIRONMENT_ID,
  EXPERIMENT_ID,
  FLAG_KEY,
  makeSdkRouteHarness,
  sha256Hex,
} from "./sdk-route-test-fixtures";

export const queueNames = Array.from({ length: EXPOSURE_QUEUE_SHARD_COUNT }, (_, shard) =>
  exposureQueueName("local", shard),
);
const producers = Object.fromEntries(
  queueNames.map((name, shard) => [exposureQueueBinding(shard), name]),
);

interface ExposureWorkerOptions {
  observe(event: string, request: Request): Promise<Response>;
  append?: (request: Request) => Promise<Response>;
}

export async function exposureQueueWorkers({ observe, append }: ExposureWorkerOptions) {
  const [evaluation, ingest] = await Promise.all([
    bundle(`
      import { DurableObject } from "cloudflare:workers";
      import { CONFIG_SNAPSHOT_VERSION_HEADER, runConfigKey } from "@splitch/contracts";
      import { AssignmentStoreDurableObjectV2, HoldoverWriteAppInventoryDurableObject, ExposureRedemptionClaimDurableObject } from "./src/index";
      export { default, HoldoverWriteOutboxDurableObject } from "./src/index";

      export class Writer extends AssignmentStoreDurableObjectV2 {
        constructor(ctx, env) {
          const queues = Object.fromEntries(Object.entries(env)
            .filter(([name]) => name.startsWith("RAW_EVENTS_QUEUE_"))
            .map(([name, queue]) => [name, {
              async send(body) {
                const response = await env.OBSERVER.fetch("https://observe.test/" + name, {
                  method: "POST", body: JSON.stringify(body),
                });
                if (!response.ok) throw new Error("Fixture Queue send failed");
                await queue.send(body);
              },
            }]));
          super(ctx, { ...env, ...queues });
        }
        async fetch(request) {
          const path = new URL(request.url).pathname;
          if (path === "/__test/alarm") {
            await this.alarm();
            return new Response(null, { status: 204 });
          }
          await this.env.OBSERVER.fetch("https://observe.test/writer" + path);
          return super.fetch(request);
        }
      }

      export class Inventory extends HoldoverWriteAppInventoryDurableObject {
        constructor(ctx, env) { super(ctx, env); this.observer = env.OBSERVER; }
        async fetch(request) {
          await this.observer.fetch("https://observe.test/inventory" + new URL(request.url).pathname);
          return super.fetch(request);
        }
      }

      export class Claim extends ExposureRedemptionClaimDurableObject {
        constructor(ctx, env) { super(ctx, env); this.observer = env.OBSERVER; }
        async fetch(request) {
          await this.observer.fetch("https://observe.test/claim" + new URL(request.url).pathname);
          return super.fetch(request);
        }
      }

      export class ConfigStore extends DurableObject {
        async fetch() {
          await this.env.OBSERVER.fetch("https://observe.test/config/subscribe");
          const [client, server] = Object.values(new WebSocketPair());
          this.ctx.acceptWebSocket(server);
          return new Response(null, { status: 101, headers: { [CONFIG_SNAPSHOT_VERSION_HEADER]: "1" }, webSocket: client });
        }
        async readRunTargetingKeyType(appId, environmentId, experimentId, runId) {
          await this.env.OBSERVER.fetch("https://observe.test/config/frozen-run-identity");
          const entry = await this.env.CONFIG_STORE.get(runConfigKey(appId, environmentId, runId), "json");
          return entry?.data.experimentId === experimentId ? "user" : null;
        }

      }
    `),
    bundle(`
      import { WorkerEntrypoint } from "cloudflare:workers";
      import { experimentConfigKey, runConfigKey } from "@splitch/contracts";
      import { EntityMetricPrivacyDurableObject, IngestAdmissionGateDurableObject } from "../event-ingest-api/src/index";
      import worker from "../event-ingest-api/src/index";
      export { EvaluationEntrypoint, EvaluationCommitOutboxDurableObject } from "../event-ingest-api/src/index";

      export class ControlPlaneFixture extends WorkerEntrypoint {
        loadConvexExposureVerificationConfigs(input) {
          return this.resolve(input);
        }
        loadCloudflareExposureVerificationConfigs(input) {
          return this.resolve(input);
        }
        async resolve({ appId, environmentId, items }) {
          const kv = this.env.CONFIG_STORE;
          return Promise.all(items.map(async ({ flagKey, experimentId, runId }) => {
            const experiment = (await kv.get(experimentConfigKey(appId, environmentId, experimentId), "json")).data;
            const run = (await kv.get(runConfigKey(appId, environmentId, runId), "json")).data;
            return { status: "found", config: {
              appId, environmentId, flagKey, experimentId, runId, runConfigHash: run.configHash,
              targetingKey: experiment.targetingKey, targetingKeyType: experiment.targetingKeyType,
              controlVariantId: "v-control", salt: run.salt, allocation: run.allocation,
              variantSet: run.variantSet, targetingRules: run.targetingRules,
              startedAt: run.startedAt, endedAt: null,
            } };
          }));
        }
      }

      export class Gate extends IngestAdmissionGateDurableObject {
        constructor(ctx, env) { super(ctx, env); this.observer = env.OBSERVER; }
        async fetch(request) {
          const observed = await this.observer.fetch("https://observe.test/admission");
          if (!observed.ok) return Response.json({ allowed: false, retryAfterMs: 1000 });
          return super.fetch(request);
        }
      }

      export class Privacy extends EntityMetricPrivacyDurableObject {
        constructor(ctx, env) { super(ctx, env); this.observer = env.OBSERVER; }
        async fetch(request) {
          await this.observer.fetch("https://observe.test/privacy" + new URL(request.url).pathname);
          return super.fetch(request);
        }
      }

      export default {
        ...worker,
        async queue(batch, env, ctx) {
          await env.OBSERVER.fetch("https://observe.test/consumed/" + batch.queue, {
            method: "POST", body: JSON.stringify(batch.messages.map(({ body }) => body)),
          });
          if (env.CONSUME_EXPOSURES && batch.queue.includes("raw-events")) await worker.queue(batch, env, ctx);
        },
      };
    `),
  ]);
  const observer = (request: Request) => observe(new URL(request.url).pathname, request);
  const workerOptions = {
    modules: true,
    compatibilityDate: "2026-07-30",
    compatibilityFlags: ["nodejs_compat"],
  };
  const bindings = {
    SPLITCH_PLATFORM_TARGET: "local",
    SPLITCH_EVENT_INGEST_TOKEN: "fixture-ingest",
  };
  const usageQueue = "splitch-raw-evaluations-local";
  const runtime = new Miniflare({
    workers: [
      {
        ...workerOptions,
        name: "evaluation",
        script: evaluation,
        bindings,
        serviceBindings: {
          EVENT_INGEST: { name: "ingest", entrypoint: "EvaluationEntrypoint" },
          CONTROL_PLANE_API: { name: "ingest", entrypoint: "ControlPlaneFixture" },
          OBSERVER: observer,
        },
        kvNamespaces: {
          CONFIG_STORE: "configs",
          CREDENTIAL_STORE: "credentials",
          ASSIGNMENTS_KV: "assignments",
          SESSION_STORE: "sessions",
        },
        durableObjects: {
          CONFIG_STORE_WRITER: { className: "ConfigStore", useSQLite: true },
          ASSIGNMENT_STORE_WRITER: "Writer",
          HOLDOVER_WRITE_APP_INVENTORY: "Inventory",
          HOLDOVER_WRITE_OUTBOX: "HoldoverWriteOutboxDurableObject",
          EXPOSURE_REDEMPTION_CLAIMS: "Claim",
        },
        queueProducers: { ...producers, RAW_EVALUATIONS_QUEUE: usageQueue },
        ratelimits: {
          EVALUATION_RATE_LIMITER: { namespace_id: "42", simple: { limit: 1000, period: 10 } },
        },
      },
      {
        ...workerOptions,
        name: "ingest",
        script: ingest,
        bindings: {
          ...bindings,
          CONSUME_EXPOSURES: Boolean(append),
          TINYBIRD_API_URL: "https://tinybird.fixture.test",
          TINYBIRD_INGEST_TOKEN: "fixture-tinybird",
        },
        serviceBindings: { OBSERVER: observer },
        outboundService: append,
        kvNamespaces: { CONFIG_STORE: "configs" },
        durableObjects: {
          INGEST_ADMISSION_GATE: { className: "Gate", useSQLite: true },
          CONFIG_STORE_WRITER: { className: "ConfigStore", scriptName: "evaluation" },
          ENTITY_METRIC_PRIVACY: "Privacy",
          EVALUATION_COMMIT_OUTBOX: "EvaluationCommitOutboxDurableObject",
        },
        queueConsumers: Object.fromEntries(
          [...queueNames, usageQueue].map((name) => [
            name,
            { maxBatchSize: 100, maxBatchTimeout: 0 },
          ]),
        ),
      },
    ],
  });
  try {
    const fixture = await makeSdkRouteHarness({
      liveRun: true,
      runOverrides: { allocation: { control: 0, treatment: 100 } },
    });
    const credentials = await runtime.getKVNamespace("CREDENTIAL_STORE", "evaluation");
    for (const key of [
      clientKeyCacheKey(await sha256Hex(CLIENT_KEY)),
      apiKeyCacheKey(await sha256Hex(API_KEY)),
    ]) {
      const credential = await fixture.credentialKv.get(key);
      if (!credential) throw new Error("Missing fixture credential");
      await credentials.put(key, credential);
    }
    const config = await runtime.getKVNamespace("CONFIG_STORE", "evaluation");
    const [flag, experiment, run] = await Promise.all(
      [
        flagConfigKey(APP_ID, ENVIRONMENT_ID, FLAG_KEY),
        experimentConfigKey(APP_ID, ENVIRONMENT_ID, EXPERIMENT_ID),
        runConfigKey(APP_ID, ENVIRONMENT_ID, "run-42"),
      ].map(async (key) => {
        const value = await fixture.configKv.get(key);
        if (!value) throw new Error("Missing fixture configuration");
        await config.put(key, value);
        return JSON.parse(value).data;
      }),
    );
    await config.put(
      configSnapshotKey(APP_ID, ENVIRONMENT_ID, 1),
      JSON.stringify({
        schemaVersion: 1,
        appId: APP_ID,
        environmentId: ENVIRONMENT_ID,
        environmentVersion: 1,
        flags: [flag],
        experiments: [experiment],
        runs: [{ ...run, runNumber: 1 }],
      }),
    );
    return runtime;
  } catch (error) {
    await runtime.dispose();
    throw error;
  }
}

async function bundle(contents: string): Promise<string> {
  const result = await build({
    stdin: { contents, resolveDir: process.cwd() },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    conditions: ["workerd", "worker"],
    external: ["cloudflare:workers", "node:*"],
  });
  const script = result.outputFiles[0]?.text;
  if (!script) throw new Error("workerd fixture bundle is unavailable");
  return script;
}

export function dispatch(
  runtime: Awaited<ReturnType<typeof exposureQueueWorkers>>,
  path: string,
  init: RequestInit,
) {
  return runtime.dispatchFetch(`http://localhost${path}`, {
    method: init.method,
    headers: Object.fromEntries(new Headers(init.headers)),
    body: String(init.body),
  });
}
