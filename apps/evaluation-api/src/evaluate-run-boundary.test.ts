import { assignmentWriterName, type EvaluateAllResponse } from "@splitch/contracts";
import type { Miniflare } from "miniflare";
import { afterEach, describe, expect, it } from "vitest";
import { hashedAssignmentIdentity } from "./assignment/assignment-store";
import { RecordingKv, StaticSaltStore } from "./assignment/assignment-store-test-fixtures";
import { miniflareWithInventoryAndOutbox } from "./assignment/holdover-write-app-inventory-miniflare-fixture";
import {
  type AssignmentWriterNamespace,
  KvAssignmentStore,
} from "./assignment/kv-assignment-store";
import { RecordingAssignmentStore } from "./evaluate/evaluate-path-test-fixtures";
import { type EvaluationCommitEvent, EvaluationCommitSinkError } from "./evaluation-commit-sink";
import { EXPOSURE_ID_A, exposuresInit } from "./exposures-test-fixtures";
import { ofrepInit } from "./ofrep/public-shapes";
import { experimentConfigKV, flagConfigKV, runConfigKV } from "./provider/fixtures";
import {
  APP_ID,
  CLIENT_KEY,
  EXPERIMENT_ID,
  evaluateAllRouteInit,
  FLAG_KEY,
  makeSdkRouteHarness,
  sdkRouteInit,
} from "./sdk-route-test-fixtures";

const PATH = "/api/sdk/evaluate";
const OFREP = "/ofrep/v1/evaluate/flags";
const IDENTITY = { appId: APP_ID, idType: "user", targetingKey: "user-1" };
const RUN = runConfigKV({ allocation: { control: 0, treatment: 100 }, targetingRules: [] });

let runtime: Miniflare | undefined;

afterEach(async () => {
  await runtime?.dispose();
  runtime = undefined;
});

async function runBoundaryHarness(options: Parameters<typeof makeSdkRouteHarness>[0] = {}) {
  runtime = miniflareWithInventoryAndOutbox({ registerFailsRemaining: 0 });
  const writers = (await runtime.getDurableObjectNamespace(
    "ASSIGNMENT_STORE_WRITER",
  )) as unknown as AssignmentWriterNamespace;
  const writerPaths: string[] = [];
  const saltStore = new StaticSaltStore();
  // The Worker sees a stale KV replica. The writer keeps its real storage and KV projection.
  const store = new KvAssignmentStore(
    new RecordingKv(),
    {
      idFromName: (name) => writers.idFromName(name),
      get: (id) => ({
        fetch(url, init) {
          writerPaths.push(new URL(String(url)).pathname);
          return writers.get(id).fetch(url, init);
        },
      }),
    },
    saltStore,
  );
  const assignmentStore = Object.assign(new RecordingAssignmentStore(), {
    getAll: store.getAll.bind(store),
    getWinner: store.getWinner.bind(store),
    getWinnerByHash: store.getWinnerByHash.bind(store),
    put: store.put.bind(store),
    putHashed: store.putHashed.bind(store),
  });
  const harness = await makeSdkRouteHarness({
    liveRun: true,
    runOverrides: RUN,
    saltStore,
    assignmentStore,
    ...options,
  });
  const assignment = { ...IDENTITY, experimentId: EXPERIMENT_ID };
  const { targetingKeyHash } = await hashedAssignmentIdentity(saltStore, IDENTITY);
  const writer = writers.get(
    writers.idFromName(assignmentWriterName({ ...IDENTITY, targetingKeyHash })),
  );
  return {
    ...harness,
    winner: () => store.getWinner(assignment),
    seedWinner: () =>
      store.put({
        ...assignment,
        runId: "run-41",
        variant: "control",
        sourceCreatedAtMs: Date.parse("2026-07-01T00:00:00Z"),
      }),
    writer,
    writerPaths,
    targetingKeyHash,
  };
}

describe("remote evaluation at a Run boundary with stale Assignment KV", () => {
  it("serves the writer's earlier Variant without exposing the Entity in the live Run", async () => {
    const { app, exposureSink, evaluationUsageSink, seedWinner } = await runBoundaryHarness();
    await seedWinner();
    const response = await app.request(PATH, sdkRouteInit(CLIENT_KEY));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect({
      body,
      variant: response.headers.get("x-variant-name"),
      exposures: exposureSink.writes,
    }).toEqual({ body: { variant: false }, variant: "control", exposures: [] });
    expect(evaluationUsageSink.writes).toEqual([expect.objectContaining({ hasExposure: false })]);
  });

  it("replays the writer's Variant on OFREP single and both bulk endpoints", async () => {
    const { app, exposureSink, seedWinner } = await runBoundaryHarness();
    await seedWinner();
    const sdkBulk = await app.request("/api/sdk/evaluate-all", evaluateAllRouteInit(CLIENT_KEY));
    expect(sdkBulk.status).toBe(200);
    const { evaluations } = (await sdkBulk.json()) as EvaluateAllResponse;
    expect(evaluations[FLAG_KEY]).toMatchObject({
      variant: false,
      variantName: "control",
      exposureTicket: null,
    });
    const ofrepSingle = await app.request(`${OFREP}/${FLAG_KEY}`, ofrepInit(CLIENT_KEY));
    expect(ofrepSingle.status).toBe(200);
    await expect(ofrepSingle.json()).resolves.toMatchObject({ value: false, variant: "control" });
    const ofrepBulk = await app.request(OFREP, ofrepInit(CLIENT_KEY));
    expect(ofrepBulk.status).toBe(200);
    await expect(ofrepBulk.json()).resolves.toEqual({
      flags: [{ key: FLAG_KEY, value: false, variant: "control", reason: "SPLIT" }],
    });
    expect(exposureSink.writes).toEqual([]);
  });

  it("keeps the first Exposure retryable when ingest fails after an ambiguous miss", async () => {
    const accepted: EvaluationCommitEvent[] = [];
    let unavailable = true;
    const { app, winner, writerPaths } = await runBoundaryHarness({
      evaluationCommitSink: {
        async write(event) {
          if (unavailable)
            throw new EvaluationCommitSinkError("ingest_transport_failed", "offline");
          accepted.push(event);
        },
      },
    });

    expect((await app.request(PATH, sdkRouteInit(CLIENT_KEY))).status).toBe(503);
    await expect(winner()).resolves.toBeNull();
    expect(writerPaths).not.toContain("/put");

    unavailable = false;
    const retry = await app.request(PATH, sdkRouteInit(CLIENT_KEY));
    expect(retry.status).toBe(200);
    await expect(retry.json()).resolves.toEqual({ variant: true });
    expect(accepted).toEqual([
      {
        usage: expect.objectContaining({
          idempotencyKey: "test-logical-evaluation",
          hasExposure: true,
        }),
        exposures: [expect.objectContaining({ runId: "run-42", variantName: "treatment" })],
      },
    ]);
    await expect(winner()).resolves.toEqual({ runId: "run-42", variant: "treatment" });
  });

  it("keeps the writer read off first touch on a known first Run", async () => {
    const { app, writerPaths, exposureSink } = await runBoundaryHarness({
      providerOptions: {
        configUpdates: {
          async ensureSubscribed() {},
          async readCurrentFlagConfig() {
            return {
              flag: flagConfigKV(),
              experiment: experimentConfigKV(),
              run: RUN,
              runNumber: 1,
              version: 1,
            };
          },
        },
      },
    });

    expect((await app.request(PATH, sdkRouteInit(CLIENT_KEY))).status).toBe(200);
    expect(writerPaths).toEqual(["/put"]);
    expect(exposureSink.writes).toHaveLength(1);
  });

  it("does not redeem a prefetched Ticket that disagrees with the writer's winner", async () => {
    const { app, exposureSink, seedWinner } = await runBoundaryHarness();
    const prefetch = await app.request("/api/sdk/evaluate-all", evaluateAllRouteInit(CLIENT_KEY));
    const { evaluations } = (await prefetch.json()) as EvaluateAllResponse;
    const ticket = evaluations[FLAG_KEY]?.exposureTicket;
    if (!ticket) throw new Error("Expected a fresh Exposure Ticket");
    await seedWinner();

    const redemption = await app.request(
      "/api/sdk/exposures",
      exposuresInit(CLIENT_KEY, [
        {
          exposureId: EXPOSURE_ID_A,
          exposureTicket: ticket,
        },
      ]),
    );
    expect(redemption.status).toBe(202);
    await expect(redemption.json()).resolves.toEqual({
      results: [{ exposureId: EXPOSURE_ID_A, status: "suppressed", code: null }],
    });
    expect(exposureSink.writes).toEqual([]);
  });

  it("does not load winners from a writer fenced by App identity reset", async () => {
    const { app, exposureSink, seedWinner, targetingKeyHash, writer } = await runBoundaryHarness();
    await seedWinner();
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

    const evaluation = await app.request(PATH, sdkRouteInit(CLIENT_KEY));
    expect(evaluation.status).toBe(503);
    expect(exposureSink.writes).toEqual([]);
  });

  it("allows a fresh Assignment after Entity deletion removes its old winner", async () => {
    const { app, exposureSink, seedWinner, targetingKeyHash, writer, winner } =
      await runBoundaryHarness();
    await seedWinner();
    const deleted = await writer.fetch("https://assignment-store.local/delete", {
      method: "POST",
      body: JSON.stringify({
        appId: APP_ID,
        idType: "user",
        targetingKeyHash,
        deleteBeforeTsMs: Date.parse("2026-07-02T00:00:00Z"),
      }),
    });
    expect(deleted.ok).toBe(true);
    await expect(winner()).resolves.toBeNull();

    const evaluation = await app.request(PATH, sdkRouteInit(CLIENT_KEY));
    expect(evaluation.status).toBe(200);
    await expect(evaluation.json()).resolves.toEqual({ variant: true });
    expect(exposureSink.writes).toEqual([expect.objectContaining({ runId: "run-42" })]);
    await expect(winner()).resolves.toEqual({ runId: "run-42", variant: "treatment" });
  });
});
