import { assignmentWriterName, flagConfigKey } from "@splitch/contracts";
import type { Miniflare } from "miniflare";
import { afterEach, expect, it } from "vitest";
import { hashedAssignmentIdentity } from "./assignment/assignment-store";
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
  "waits for Queue acceptance before replaying a pending winner after a Run is %s",
  async (status) => {
    const { app, endRun, attempts, writer, projection } = await harness({
      interruptDelivery: () => true,
    });
    expect((await app.request("/api/sdk/evaluate", sdkRouteInit(CLIENT_KEY))).status).toBe(503);
    endRun(status);
    const sdk = await app.request("/api/sdk/evaluate", sdkRouteInit(CLIENT_KEY));
    expect(sdk.status).toBe(503);
    const ofrep = await app.request(`/ofrep/v1/evaluate/flags/${FLAG_KEY}`, ofrepInit(CLIENT_KEY));
    expect(ofrep.status).toBe(503);
    expect(attempts).toHaveLength(0);
    expect(await projection()).toBeNull();
    expect((await writer.fetch("https://assignment-store.local/__test/alarm")).status).toBe(204);
    expect(attempts).toHaveLength(1);
    const replay = await app.request("/api/sdk/evaluate", sdkRouteInit(CLIENT_KEY));
    expect(replay.status).toBe(200);
    await expect(replay.json()).resolves.toEqual({ variant: true });
  },
);

it.each([5_000, 3_600_000])(
  "keeps the earliest delivery alarm with a %i ms deadline",
  async (offset) => {
    const { app, writer } = await harness({ interruptDelivery: () => true });
    const alarmUrl = "https://assignment-store.local/__test/scheduled-alarm";
    const start = Date.now();
    const original = start + offset;
    await writer.fetch(alarmUrl, { method: "PUT", body: JSON.stringify(original) });
    expect((await app.request("/api/sdk/evaluate", sdkRouteInit(CLIENT_KEY))).status).toBe(503);
    const scheduled = await (await writer.fetch(alarmUrl)).json();
    if (offset < 30_000) {
      expect(scheduled).toBe(original);
    } else {
      expect(scheduled).toBeGreaterThanOrEqual(start + 30_000);
      expect(scheduled).toBeLessThanOrEqual(Date.now() + 30_000);
    }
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
  expect(replay.status).toBe(503);
  expect(assignmentHops.filter((path) => path === "/reserve-assignment")).toHaveLength(1);
  expect(attempts).toHaveLength(0);
});

it("skips the active writer during bulk prefetch on an unconditional first Run", async () => {
  const { app, assignmentHops, useRun } = await harness();
  useRun(41);
  const response = await app.request("/api/sdk/evaluate-all", evaluateAllRouteInit(CLIENT_KEY));
  expect(response.status).toBe(200);
  expect(assignmentHops).toEqual([]);
});

it("serves healthy Flags in both bulk routes while a sibling's first Exposure is pending", async () => {
  const { app, configKv, attempts } = await harness({ interruptDelivery: () => true });
  const sibling = "healthy";
  configKv.put(
    flagConfigKey(APP_ID, ENVIRONMENT_ID, sibling),
    flagConfigKV({ key: sibling, experimentId: `exp-${sibling}` }),
  );
  const first = await app.request("/api/sdk/evaluate", sdkRouteInit(CLIENT_KEY));
  expect(first.status).toBe(503);
  const sdk = await app.request("/api/sdk/evaluate-all", evaluateAllRouteInit(CLIENT_KEY));
  expect(sdk.status).toBe(200);
  await expect(sdk.json()).resolves.toMatchObject({
    evaluations: {
      [FLAG_KEY]: { reason: "ERROR", errorCode: "SERVICE_UNAVAILABLE", exposureTicket: null },
      [sibling]: { variantName: "treatment", errorCode: null },
    },
  });
  const ofrep = await app.request("/ofrep/v1/evaluate/flags", ofrepInit(CLIENT_KEY));
  expect(ofrep.status).toBe(200);
  await expect(ofrep.json()).resolves.toMatchObject({
    flags: expect.arrayContaining([
      expect.objectContaining({
        key: FLAG_KEY,
        errorCode: "GENERAL",
        errorDetails: "SERVICE_UNAVAILABLE",
      }),
      expect.objectContaining({ key: sibling, variant: "treatment" }),
    ]),
  });
  expect(attempts).toHaveLength(0);
});

it("isolates a conflicting retained Assignment to its Experiment in bulk", async () => {
  const saltStore = {
    currentKeyVersion: async () => "v2",
    retainedKeyVersions: async () => ["v2", "v1"],
    saltFor: async (_app: string, version: string) =>
      new TextEncoder().encode(`test-salt-${version}`),
  };
  const { app, configKv } = await harness({ routeOptions: { saltStore } });
  if (!runtime) throw new Error("Missing Assignment writer test runtime");
  const writers = await runtime.getDurableObjectNamespace("ASSIGNMENT_STORE_WRITER");
  const sibling = "sibling";
  configKv.put(
    flagConfigKey(APP_ID, ENVIRONMENT_ID, sibling),
    flagConfigKV({ key: sibling, experimentId: `exp-${sibling}` }),
  );
  for (const identityVersion of ["v1", "v2"]) {
    const identity = { appId: APP_ID, idType: "user", targetingKey: "user-1", identityVersion };
    const { targetingKeyHash } = await hashedAssignmentIdentity(saltStore, identity);
    // Seed conflicting historical records at their writers. App admission rejects a stale epoch.
    const writer = writers.get(
      writers.idFromName(assignmentWriterName({ ...identity, targetingKeyHash })),
    );
    const stored = await writer.fetch("https://assignment-store.local/put", {
      method: "POST",
      body: JSON.stringify({
        appId: APP_ID,
        idType: identity.idType,
        identityVersion,
        targetingKeyHash,
        experimentId: "exp-7",
        runId: "run-41",
        variant: identityVersion === "v1" ? "control" : "treatment",
        sourceCreatedAtMs: Date.parse("2026-07-01T00:00:00Z"),
      }),
    });
    expect(stored.status).toBe(200);
  }
  const response = await app.request("/api/sdk/evaluate-all", evaluateAllRouteInit(CLIENT_KEY));
  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toMatchObject({
    evaluations: {
      [FLAG_KEY]: { reason: "ERROR" },
      [sibling]: { variantName: "treatment", errorCode: null },
    },
  });
});

it("returns a bad request for a malformed internal winner read", async () => {
  const { writer } = await harness();
  for (const body of ["null", "{"]) {
    const response = await writer.fetch("https://assignment-store.local/winners", {
      method: "POST",
      body,
    });
    expect(response.status).toBe(400);
  }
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
