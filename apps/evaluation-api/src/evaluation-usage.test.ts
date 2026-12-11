import type { ErrorResponse } from "@splitch/contracts";
import { describe, expect, it } from "vitest";
import { StaticSaltStore } from "./assignment/assignment-store-test-fixtures";
import {
  APP_ID,
  CLIENT_KEY,
  evaluateAllRouteInit,
  makeSdkRouteHarness,
  sdkRouteInit,
} from "./sdk-route-test-fixtures";

const PATH = "/api/sdk/evaluate";

describe("POST /api/sdk/evaluate: served usage", () => {
  it.each<[string, NonNullable<Parameters<typeof makeSdkRouteHarness>[0]>, boolean]>([
    ["disabled", { flagOverrides: { enabled: false } }, false],
    ["default", { flagOverrides: { experimentId: null, targetingRules: [] } }, false],
    [
      "Exposure-bearing",
      {
        liveRun: true,
        runOverrides: { allocation: { control: 0, treatment: 100 }, targetingRules: [] },
      },
      true,
    ],
  ])(
    "counts a successful %s Evaluation with its reporting dimensions",
    async (_name, options, hasExposure) => {
      const { app, servedUsage } = await makeSdkRouteHarness(options);
      const init = sdkRouteInit(CLIENT_KEY);
      const headers = new Headers(init.headers);
      headers.delete("Idempotency-Key");
      const response = await app.request(PATH, { ...init, headers });
      expect(response.status).toBe(200);
      expect(servedUsage).toEqual([
        {
          organizationId: "org_verify",
          appId: APP_ID,
          identityVersion: "v1",
          environmentId: "env-1",
          flagKey: "checkout-banner",
          sdkRuntime: "unknown",
          evaluationCount: 1,
          isBatch: false,
          hasExposure,
        },
      ]);
    },
  );
});

describe("POST /api/sdk/evaluation-telemetry: cached Evaluation telemetry", () => {
  it("records cache telemetry as non-billable and does not expose a Targeting Key", async () => {
    const { app, evaluationUsageSink } = await makeSdkRouteHarness();
    const res = await app.request("/api/sdk/evaluation-telemetry", {
      method: "POST",
      headers: {
        authorization: `Bearer ${CLIENT_KEY}`,
        "content-type": "application/json",
        "idempotency-key": "cache-hit-1",
        "x-splitch-sdk-runtime": "javascript",
      },
      body: JSON.stringify({ flagKey: "checkout-banner", idempotencyKey: "cache-hit-1" }),
    });

    expect(res.status).toBe(200);
    expect(evaluationUsageSink.writes).toEqual([
      expect.objectContaining({
        evaluationCount: 0,
        isCached: true,
        hasExposure: false,
        flagKey: "checkout-banner",
        sdkRuntime: "javascript",
      }),
    ]);
    expect(JSON.stringify(evaluationUsageSink.writes)).not.toContain("targetingKey");
  });

  it("rejects cache telemetry when the body identity differs from Idempotency-Key", async () => {
    const { app, evaluationUsageSink } = await makeSdkRouteHarness();
    const res = await app.request("/api/sdk/evaluation-telemetry", {
      method: "POST",
      headers: {
        authorization: `Bearer ${CLIENT_KEY}`,
        "content-type": "application/json",
        "idempotency-key": "cache-hit-header",
      },
      body: JSON.stringify({ flagKey: "checkout-banner", idempotencyKey: "cache-hit-body" }),
    });

    expect(res.status).toBe(400);
    expect(((await res.json()) as ErrorResponse).code).toBe("VALIDATION_ERROR");
    expect(evaluationUsageSink.writes).toEqual([]);
  });
});

describe("App identity reset traffic gate", () => {
  it("fails evaluate, evaluate-all, and cached usage before any usage write", async () => {
    const saltStore = new BlockingSaltStore();
    const { app, evaluationUsageSink, servedUsage } = await makeSdkRouteHarness({ saltStore });
    const cached = {
      method: "POST",
      headers: {
        authorization: `Bearer ${CLIENT_KEY}`,
        "content-type": "application/json",
        "idempotency-key": "cache-reset",
      },
      body: JSON.stringify({ flagKey: "checkout-banner", idempotencyKey: "cache-reset" }),
    };

    const responses = await Promise.all([
      app.request(PATH, sdkRouteInit(CLIENT_KEY)),
      app.request("/api/sdk/evaluate-all", evaluateAllRouteInit(CLIENT_KEY)),
      app.request("/api/sdk/evaluation-telemetry", cached),
    ]);

    expect(responses.map((response) => response.status)).toEqual([503, 503, 503]);
    expect(servedUsage).toEqual([]);
    expect(evaluationUsageSink.writes).toEqual([]);
  });
});

class BlockingSaltStore extends StaticSaltStore {
  override async currentKeyVersion(): Promise<string> {
    throw new Error("App identity reset is in progress");
  }
}
