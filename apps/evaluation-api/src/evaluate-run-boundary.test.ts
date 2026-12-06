import type { EvaluateAllResponse } from "@splitch/contracts";
import type { Miniflare } from "miniflare";
import { afterEach, describe, expect, it } from "vitest";
import { EXPOSURE_ID_A, exposuresInit } from "./exposures-test-fixtures";
import { firstTouchWorker, signal } from "./first-touch-test-fixtures";
import { ofrepInit } from "./ofrep/public-shapes";
import {
  APP_ID,
  CLIENT_KEY,
  evaluateAllRouteInit,
  FLAG_KEY,
  sdkRouteInit,
} from "./sdk-route-test-fixtures";

const SDK = "/api/sdk/evaluate";
const OFREP = "/ofrep/v1/evaluate/flags";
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

describe("authoritative first Exposure across a Run boundary", () => {
  it("replays a durable winner on SDK and OFREP single and bulk despite stale KV", async () => {
    const { app, attempts, evaluationUsageSink, seedWinner } = await harness();
    await seedWinner();
    const response = await app.request(SDK, sdkRouteInit(CLIENT_KEY));
    expect(response.status).toBe(200);
    expect(response.headers.get("x-variant-name")).toBe("control");
    await expect(response.json()).resolves.toEqual({ variant: false });

    const sdkBulk = await app.request("/api/sdk/evaluate-all", evaluateAllRouteInit(CLIENT_KEY));
    expect(sdkBulk.status).toBe(200);
    const { evaluations } = (await sdkBulk.json()) as EvaluateAllResponse;
    expect(evaluations[FLAG_KEY]).toMatchObject({
      variant: false,
      variantName: "control",
      exposureTicket: null,
    });
    const ofrep = await app.request(`${OFREP}/${FLAG_KEY}`, ofrepInit(CLIENT_KEY));
    expect(ofrep.status).toBe(200);
    await expect(ofrep.json()).resolves.toMatchObject({ value: false, variant: "control" });
    const ofrepBulk = await app.request(OFREP, ofrepInit(CLIENT_KEY));
    expect(ofrepBulk.status).toBe(200);
    await expect(ofrepBulk.json()).resolves.toEqual({
      flags: [{ key: FLAG_KEY, value: false, variant: "control", reason: "SPLIT" }],
    });
    expect(attempts).toEqual([]);
    expect(evaluationUsageSink.writes.every((usage) => !usage.hasExposure)).toBe(true);
  });

  it("reserves on the first Run before waiting for ingest, so an overlapping later Run replays it", async () => {
    const entered = signal();
    const release = signal();
    const lookedUp = signal();
    let reservations = 0;
    const { app, useRun, assignmentHops, attempts, evaluationUsageSink, projection } =
      await harness({
        onAssignmentHop: (path) => {
          if (path !== "/reserve-assignment") return;
          reservations += 1;
          if (reservations === 2) lookedUp.resolve();
        },
        beforeIngest: async (exposure) => {
          if (exposure.runId === "run-41") {
            entered.resolve();
            await release.promise;
          }
        },
      });
    useRun(41);
    const first = app.request(SDK, sdkRouteInit(CLIENT_KEY, { "idempotency-key": "run-41" }));
    await entered.promise;
    expect(assignmentHops).toEqual(["/reserve-assignment", "/deliver"]);
    try {
      expect(await projection()).toBeNull();
      useRun(42);
      const overlap = app.request(
        `${OFREP}/${FLAG_KEY}`,
        ofrepInit(CLIENT_KEY, { "idempotency-key": "run-42" }),
      );
      await lookedUp.promise;
      release.resolve();
      await expect((await first).json()).resolves.toEqual({ variant: false });
      await expect((await overlap).json()).resolves.toMatchObject({
        value: false,
        variant: "control",
      });
      expect(attempts).toEqual([
        expect.objectContaining({ runId: "run-41", variantName: "control" }),
      ]);
      expect(evaluationUsageSink.writes).toEqual([
        expect.objectContaining({ idempotencyKey: "run-42", hasExposure: false }),
      ]);
    } finally {
      release.resolve();
    }
  });

  it("lets the writer alarm deliver an interrupted handoff without another Evaluation", async () => {
    let interrupt = true;
    const { app, attempts, projection, writer, winningAssignment } = await harness({
      interruptDelivery: () => interrupt,
    });
    const lost = await app.request(SDK, sdkRouteInit(CLIENT_KEY));
    expect(lost.status).toBe(503);
    expect(attempts).toEqual([]);
    await expect(projection()).resolves.toBeNull();
    await expect(winningAssignment()).resolves.toEqual({ runId: "run-42", variant: "treatment" });

    interrupt = false;
    const alarm = await writer.fetch("https://assignment-store.local/__test/alarm");
    expect(alarm.status).toBe(204);
    expect(attempts).toEqual([
      expect.objectContaining({ runId: "run-42", variantName: "treatment" }),
    ]);
    expect(await projection()).toContain("run-42");
  });

  it("resumes a Run 41 handoff on a Run 42 request with a different idempotency key", async () => {
    let interrupt = true;
    const { app, attempts, useRun, evaluationUsageSink } = await harness({
      interruptDelivery: () => interrupt,
    });
    useRun(41);
    expect(
      (await app.request(SDK, sdkRouteInit(CLIENT_KEY, { "idempotency-key": "run-41" }))).status,
    ).toBe(503);
    expect(attempts).toEqual([]);
    interrupt = false;
    useRun(42);
    const later = await app.request(SDK, sdkRouteInit(CLIENT_KEY, { "idempotency-key": "run-42" }));
    expect(later.status).toBe(200);
    await expect(later.json()).resolves.toEqual({ variant: false });
    expect(attempts).toEqual([
      expect.objectContaining({ runId: "run-41", variantName: "control" }),
    ]);
    expect(evaluationUsageSink.writes).toEqual([
      expect.objectContaining({ idempotencyKey: "run-42", hasExposure: false }),
    ]);
  });
});

describe("retrying an accepted first Exposure", () => {
  it.each(["SDK", "OFREP"])(
    "replays an ambiguous %s ingest acknowledgment with the original Exposure",
    async (route) => {
      let lost = true;
      const { app, attempts, accepted, winningAssignment } = await harness({
        afterIngest: async () => {
          if (lost) {
            lost = false;
            throw new Error("Response lost after acceptance");
          }
        },
      });
      const send = () =>
        route === "SDK"
          ? app.request(SDK, sdkRouteInit(CLIENT_KEY))
          : app.request(
              `${OFREP}/${FLAG_KEY}`,
              ofrepInit(CLIENT_KEY, { "idempotency-key": "ofrep-retry" }),
            );
      expect((await send()).status).toBe(503);
      expect((await send()).status).toBe(200);
      expect(attempts).toHaveLength(2);
      expect(attempts[1]).toEqual(attempts[0]);
      expect(accepted.size).toBe(1);
      await expect(winningAssignment()).resolves.toEqual({ runId: "run-42", variant: "treatment" });
    },
  );
});

it("measures the legacy first-Run first touch as one Assignment call", async () => {
  const { app, assignmentHops, useRun } = await harness({
    routeOptions: { firstExposure: undefined },
  });
  useRun(41);
  expect((await app.request(SDK, sdkRouteInit(CLIENT_KEY))).status).toBe(200);
  expect(assignmentHops).toEqual(["/put-assignment"]);
});

describe("first Exposure Ticket redemption", () => {
  it("lets a prefetched Ticket contend with the remote winner without adding an Exposure", async () => {
    const { app, attempts, seedWinner } = await harness();
    const request = await ticketRequest(app);
    expect(attempts).toEqual([]);
    await seedWinner();
    const response = await app.request("/api/sdk/exposures", request);
    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({
      results: [{ exposureId: EXPOSURE_ID_A, status: "suppressed", code: null }],
    });
    expect(attempts).toEqual([]);
  });

  it("retains the signed Ticket's Exposure across an interrupted delivery and an ambiguous acknowledgment", async () => {
    let interrupt = true;
    let lost = true;
    const { app, attempts, accepted, projection } = await harness({
      interruptDelivery: () => interrupt,
      afterIngest: async () => {
        if (lost) {
          lost = false;
          throw new Error("Queue acknowledgment lost");
        }
      },
    });
    const request = await ticketRequest(app);
    const send = () => app.request("/api/sdk/exposures", request);
    await expect((await send()).json()).resolves.toMatchObject({
      results: [{ status: "rejected" }],
    });
    expect(attempts).toEqual([]);
    expect(await projection()).toBeNull();
    interrupt = false;
    await expect((await send()).json()).resolves.toMatchObject({
      results: [{ status: "rejected" }],
    });
    await expect((await send()).json()).resolves.toMatchObject({
      results: [{ status: "accepted" }],
    });
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toEqual(attempts[0]);
    expect(accepted.size).toBe(1);
  });

  it("purges an interrupted handoff when the writer is fenced by App identity reset", async () => {
    const { app, attempts, projection, targetingKeyHash, writer } = await harness({
      interruptDelivery: () => true,
    });
    expect((await app.request(SDK, sdkRouteInit(CLIENT_KEY))).status).toBe(503);
    const reset = await writer.fetch("https://assignment-store.local/reset-app", {
      method: "POST",
      body: JSON.stringify({
        appId: APP_ID,
        idType: "user",
        targetingKeyHash,
        destroyedVersions: ["v1"],
      }),
    });
    expect(reset.ok).toBe(true);
    await expect(reset.json()).resolves.toMatchObject({ assignments: {} });
    await writer.fetch("https://assignment-store.local/__test/alarm");
    expect((await app.request(SDK, sdkRouteInit(CLIENT_KEY))).status).toBe(503);
    expect(attempts).toEqual([]);
    expect(await projection()).toBeNull();
  });

  it("purges a pre-deletion reservation and allows a fresh Assignment after Entity deletion", async () => {
    let interrupt = true;
    let now = Date.parse("2026-07-03T00:00:00Z");
    const { app, attempts, targetingKeyHash, writer, winningAssignment } = await harness({
      interruptDelivery: () => interrupt,
      routeOptions: { exposureNow: () => new Date(now) },
    });
    expect((await app.request(SDK, sdkRouteInit(CLIENT_KEY))).status).toBe(503);
    const deleted = await writer.fetch("https://assignment-store.local/delete", {
      method: "POST",
      body: JSON.stringify({
        appId: APP_ID,
        idType: "user",
        targetingKeyHash,
        deleteBeforeTsMs: now,
      }),
    });
    expect(deleted.ok).toBe(true);
    await expect(winningAssignment()).resolves.toBeNull();
    now += 1_000;
    interrupt = false;
    expect((await app.request(SDK, sdkRouteInit(CLIENT_KEY))).status).toBe(200);
    expect(attempts).toHaveLength(1);
    await expect(winningAssignment()).resolves.toEqual({ runId: "run-42", variant: "treatment" });
  });
});

it("purges pending writer deliveries during App deletion finalize", async () => {
  const { app, appInventory, attempts, projection, writer } = await harness({
    interruptDelivery: () => true,
  });
  expect((await app.request(SDK, sdkRouteInit(CLIENT_KEY))).status).toBe(503);
  const deletion = "app-deletion";
  const cutoff = Date.parse("2026-07-03T00:00:00Z");
  await appInventory.beginDeletion(APP_ID, deletion, cutoff);
  await writer.fetch("https://assignment-store.local/__test/alarm");
  expect(attempts).toEqual([]);
  await appInventory.markD1Deleted(APP_ID, deletion, cutoff);
  await appInventory.finalizeDeletion(APP_ID, deletion, cutoff);

  const exported = await writer.fetch("https://assignment-store.local/export");
  await expect(exported.json()).resolves.toMatchObject({ assignments: {} });
  await writer.fetch("https://assignment-store.local/__test/alarm");
  expect(attempts).toEqual([]);
  expect(await projection()).toBeNull();
});

async function ticketRequest(app: Awaited<ReturnType<typeof harness>>["app"]) {
  const prefetch = await app.request("/api/sdk/evaluate-all", evaluateAllRouteInit(CLIENT_KEY));
  const { evaluations } = (await prefetch.json()) as EvaluateAllResponse;
  const ticket = evaluations[FLAG_KEY]?.exposureTicket;
  if (!ticket) throw new Error("Expected a fresh Exposure Ticket");
  return exposuresInit(CLIENT_KEY, [{ exposureId: EXPOSURE_ID_A, exposureTicket: ticket }]);
}
