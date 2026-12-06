import { flagConfigKey } from "@splitch/contracts";
import type { Miniflare } from "miniflare";
import { afterEach, expect, it } from "vitest";
import { firstTouchWorker } from "./first-touch-test-fixtures";
import { ofrepInit } from "./ofrep/public-shapes";
import { flagConfigKV } from "./provider/fixtures";
import {
  APP_ID,
  CLIENT_KEY,
  ENVIRONMENT_ID,
  evaluateAllRouteInit,
  FLAG_KEY,
  sdkRouteInit,
} from "./sdk-route-test-fixtures";

let runtime: Miniflare | undefined;
afterEach(async () => {
  await runtime?.dispose();
  runtime = undefined;
});

function harness(options: Omit<Parameters<typeof firstTouchWorker>[0], "setup"> = {}) {
  return firstTouchWorker({
    ...options,
    setup: (worker) => {
      runtime = worker;
    },
  });
}

it.each(["ended", "archived"] as const)(
  "serves the pending winner after a Run is %s",
  async (status) => {
    const { app, endRun, attempts } = await harness({ interruptDelivery: () => true });
    expect((await app.request("/api/sdk/evaluate", sdkRouteInit(CLIENT_KEY))).status).toBe(503);
    endRun(status);
    const sdk = await app.request("/api/sdk/evaluate", sdkRouteInit(CLIENT_KEY));
    expect(sdk.status).toBe(200);
    await expect(sdk.json()).resolves.toEqual({ variant: true });
    const ofrep = await app.request(`/ofrep/v1/evaluate/flags/${FLAG_KEY}`, ofrepInit(CLIENT_KEY));
    expect(ofrep.status).toBe(200);
    await expect(ofrep.json()).resolves.toMatchObject({ variant: "treatment", value: true });
    expect(attempts).toHaveLength(0);
  },
);

it("delivers each Entity's Exposure when callers reuse one billing key", async () => {
  const { app, accepted, attempts } = await harness();
  for (const targetingKey of ["one", "two"]) {
    const response = await app.request(
      "/api/sdk/evaluate",
      sdkRouteInit(CLIENT_KEY, { "idempotency-key": "shared" }, { targetingKey }),
    );
    expect(response.status).toBe(200);
  }
  expect(accepted.size).toBe(2);
  expect(attempts).toHaveLength(2);
});

it("keeps a first-Run winner pending in a retained identity epoch", async () => {
  let version = "v1";
  const { app, attempts, assignmentHops, useRun } = await harness({
    interruptDelivery: () => true,
    routeOptions: {
      saltStore: {
        currentKeyVersion: async () => version,
        retainedKeyVersions: async () => (version === "v1" ? ["v1"] : ["v2", "v1"]),
        saltFor: async (_app, epoch) => new TextEncoder().encode(`test-salt-${epoch}`),
      },
    },
  });
  useRun(41);
  expect((await app.request("/api/sdk/evaluate", sdkRouteInit(CLIENT_KEY))).status).toBe(503);
  version = "v2";
  const replay = await app.request("/api/sdk/evaluate", sdkRouteInit(CLIENT_KEY));
  expect(replay.status).toBe(200);
  await expect(replay.json()).resolves.toEqual({ variant: false });
  expect(assignmentHops.filter((path) => path === "/reserve-assignment")).toHaveLength(1);
  expect(attempts).toHaveLength(0);
});

it.each(["sdk", "ofrep"])(
  "reads one Entity writer across 130 uncached Experiment Flags in %s bulk",
  async (door) => {
    const { app, configKv, assignmentHops, attempts } = await harness();
    for (let i = 1; i < 130; i += 1) {
      const key = `flag-${i}`;
      configKv.put(
        flagConfigKey(APP_ID, ENVIRONMENT_ID, key),
        flagConfigKV({ key, id: key, experimentId: `exp-${key}` }),
      );
    }
    const response =
      door === "sdk"
        ? await app.request("/api/sdk/evaluate-all", evaluateAllRouteInit(CLIENT_KEY))
        : await app.request("/ofrep/v1/evaluate/flags", ofrepInit(CLIENT_KEY));
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      flags?: { variant: string }[];
      evaluations?: Record<string, { variantName: string }>;
    };
    const variants =
      body.flags?.map((flag) => flag.variant) ??
      Object.values(body.evaluations ?? {}).map((entry) => entry.variantName);
    expect(variants).toHaveLength(130);
    expect(new Set(variants)).toEqual(new Set(["treatment"]));
    expect(assignmentHops).toEqual(["/winners"]);
    expect(attempts).toHaveLength(0);
  },
);

it("measures the legacy first-Run first touch as one Assignment call", async () => {
  const { app, assignmentHops, useRun } = await harness({
    routeOptions: { firstExposure: undefined },
  });
  useRun(41);
  expect((await app.request("/api/sdk/evaluate", sdkRouteInit(CLIENT_KEY))).status).toBe(200);
  expect(assignmentHops).toEqual(["/put-assignment"]);
});
