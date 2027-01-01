import {
  clientKeyCacheKey,
  configSnapshotKey,
  type EvaluationUsageFlush,
  flagConfigKey,
} from "@splitch/contracts";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { expect, it, vi } from "vitest";
import { ofrepInit } from "./ofrep/public-shapes";
import {
  APP_ID,
  CLIENT_KEY,
  ENVIRONMENT_ID,
  evaluateAllRouteInit,
  FLAG_KEY,
  makeSdkRouteHarness,
  sdkRouteInit,
  sha256Hex,
} from "./sdk-route-test-fixtures";

it("flushes actual Evaluation Worker responses through a workerd Queue with zero usage RPCs", async () => {
  const bindingFetch = vi.fn(async () => new Response(null, { status: 503 }));
  const received: EvaluationUsageFlush[] = [];
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        import { DurableObject } from "cloudflare:workers";
        import { CONFIG_SNAPSHOT_VERSION_HEADER } from "@splitch/contracts";
        import worker from "./src/index";
        export * from "./src/index";
        export class ConfigStore extends DurableObject {
          async fetch() {
            const [client, server] = Object.values(new WebSocketPair());
            this.ctx.acceptWebSocket(server);
            return new Response(null, {
              status: 101, webSocket: client, headers: { [CONFIG_SNAPSHOT_VERSION_HEADER]: "1" },
            });
          }
        }
        export default {
          ...worker,
          async queue(batch, env) {
            await env.USAGE_OBSERVER.fetch("https://fixture.test/usage", {
              method: "POST",
              body: JSON.stringify(batch.messages.map(({ body }) => body)),
            });
          },
        };
      `,
    },
    format: "esm",
    bundle: true,
    write: false,
    external: ["node:*", "cloudflare:workers"],
  });
  const script = bundle.outputFiles[0]?.text;
  if (script === undefined) throw new Error("Missing evaluation usage Worker bundle");
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      script,
      modules: true,
      compatibilityDate: "2026-07-30",
      compatibilityFlags: ["nodejs_compat"],
      bindings: { SPLITCH_PLATFORM_TARGET: "local" },
      serviceBindings: {
        EVENT_INGEST: bindingFetch,
        CONTROL_PLANE_API: bindingFetch,
        USAGE_OBSERVER: async (request: Pick<Request, "json">) => {
          received.push(...((await request.json()) as EvaluationUsageFlush[]));
          return new Response(null, { status: 204 });
        },
      },
      kvNamespaces: ["CONFIG_STORE", "CREDENTIAL_STORE", "ASSIGNMENTS_KV", "SESSION_STORE"],
      durableObjects: {
        CONFIG_STORE_WRITER: { className: "ConfigStore", useSQLite: true },
        ASSIGNMENT_STORE_WRITER: "AssignmentStoreDurableObjectV2",
        HOLDOVER_WRITE_APP_INVENTORY: "HoldoverWriteAppInventoryDurableObject",
        HOLDOVER_WRITE_OUTBOX: "HoldoverWriteOutboxDurableObject",
        EXPOSURE_REDEMPTION_CLAIMS: "ExposureRedemptionClaimDurableObject",
      },
      queueProducers: { RAW_EVALUATIONS_QUEUE: "splitch-raw-evaluations-local" },
      queueConsumers: { "splitch-raw-evaluations-local": { maxBatchSize: 1 } },
      ratelimits: {
        EVALUATION_RATE_LIMITER: { namespace_id: "42", simple: { limit: 1000, period: 10 } },
      },
    }),
  );
  try {
    const fixture = await makeSdkRouteHarness({
      flagOverrides: { experimentId: null, enabled: false, targetingRules: [] },
    });
    const key = clientKeyCacheKey(await sha256Hex(CLIENT_KEY));
    const credential = await fixture.credentialKv.get(key);
    const flagKey = flagConfigKey(APP_ID, ENVIRONMENT_ID, FLAG_KEY);
    const flag = await fixture.configKv.get(flagKey);
    if (credential === null || flag === null) throw new Error("Evaluation fixtures are incomplete");
    await (await mf.getKVNamespace("CREDENTIAL_STORE")).put(key, credential);
    await (await mf.getKVNamespace("CONFIG_STORE")).put(
      configSnapshotKey(APP_ID, ENVIRONMENT_ID, 1),
      JSON.stringify({
        schemaVersion: 1,
        appId: APP_ID,
        environmentId: ENVIRONMENT_ID,
        environmentVersion: 1,
        flags: [JSON.parse(flag).data],
        experiments: [],
        runs: [],
      }),
    );

    const dispatch = (path: string, init: RequestInit) =>
      mf.dispatchFetch(`http://localhost${path}`, {
        method: init.method,
        headers: Object.fromEntries(new Headers(init.headers)),
        body: String(init.body),
      });
    const responses = [
      await dispatch("/api/sdk/evaluate", sdkRouteInit(CLIENT_KEY)),
      await dispatch("/api/sdk/evaluate-all", evaluateAllRouteInit(CLIENT_KEY)),
      await dispatch(`/ofrep/v1/evaluate/flags/${FLAG_KEY}`, ofrepInit(CLIENT_KEY)),
      await dispatch("/ofrep/v1/evaluate/flags", ofrepInit(CLIENT_KEY)),
    ];
    for (const response of responses) expect(response.status).toBe(200);

    await vi.waitFor(
      () =>
        expect(
          received.flatMap(({ rows }) => rows).reduce((sum, row) => sum + row.evaluationCount, 0),
        ).toBe(4),
      { timeout: 5_000 },
    );
    expect(bindingFetch).not.toHaveBeenCalled();
  } finally {
    await mf.dispose();
  }
}, 15_000);
