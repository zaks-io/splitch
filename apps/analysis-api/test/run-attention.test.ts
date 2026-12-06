import { reset, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports as worker } from "cloudflare:workers";
import { getRoute, RunAttentionBatchResponseSchema } from "@splitch/contracts";
import { delegatedRequest } from "@splitch/worker-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  APP_ID,
  ENVIRONMENT_ID,
  EXPERIMENT_ID,
  OTHER_APP_ID,
  RUN_ID,
} from "../src/results-test-support";
import { NOW, shift, TinybirdFixture, WATERMARK } from "./run-attention-fixture";

const RUN = { environmentId: ENVIRONMENT_ID, experimentId: EXPERIMENT_ID, runId: RUN_ID };
const route = getRoute("analysis_run_attention_batch");
if (!route) throw new Error("Missing Run attention route");
const attentionRoute = route;

let tinybird: TinybirdFixture;

function request(
  appId: string,
  runs: (typeof RUN)[],
  authorizedApp = appId,
  environmentId: string | null = null,
) {
  return delegatedRequest(
    attentionRoute,
    {
      operation: attentionRoute.id,
      actorId: "actor_attention",
      appId: authorizedApp,
      orgId: null,
      environmentId,
    },
    { params: { appId }, body: { runs } },
  );
}

async function read(appId: string, runs: (typeof RUN)[] = [RUN]) {
  const response = await worker.ControlPlaneEntrypoint.fetch(request(appId, runs));
  expect(response.status).toBe(200);
  return RunAttentionBatchResponseSchema.parse(await response.json()).items;
}

function stub(appId = APP_ID) {
  return env.APP_RUN_ATTENTION.getByName(appId);
}

beforeEach(() => {
  tinybird = new TinybirdFixture();
  vi.stubGlobal("fetch", tinybird.fetch);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(async () => {
  await reset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("blocks direct public access and enforces delegated App and Environment scope", async () => {
  const publicResponse = await worker.default.fetch(request(APP_ID, [RUN]));
  expect(publicResponse.status).toBe(404);
  const wrongApp = await worker.ControlPlaneEntrypoint.fetch(request(APP_ID, [RUN], OTHER_APP_ID));
  expect(wrongApp.status).toBe(500);
  const wrongEnvironment = await worker.ControlPlaneEntrypoint.fetch(
    request(APP_ID, [RUN], APP_ID, "env_wrong"),
  );
  expect(wrongEnvironment.status).toBe(403);
  expect(tinybird.calls).toEqual([]);
});

it("bounds production to four Runs per alarm and reads 200 unchanged summaries without computing Results", async () => {
  const runs = Array.from({ length: 200 }, (_, index) => ({
    ...RUN,
    experimentId: `exp_${index}`,
    runId: `run_${index}`,
  }));
  const initial = await read(APP_ID, runs);
  expect(
    initial.every(({ reading }) => reading.state === "unavailable" && reading.reason === "missing"),
  ).toBe(true);
  expect(tinybird.calls).toEqual(["analysis_run_attention_evidence"]);

  await expect(runDurableObjectAlarm(stub())).resolves.toBe(true);
  expect(tinybird.calls.filter((pipe) => pipe === "analysis_run_inputs")).toHaveLength(4);
  for (let batch = 1; batch < 50; batch += 1) await runDurableObjectAlarm(stub());

  tinybird.calls.length = 0;
  const first = await read(APP_ID, runs);
  expect(first).toHaveLength(200);
  expect(first.every(({ reading }) => reading.state === "ready")).toBe(true);
  expect(await read(APP_ID, runs)).toEqual(first);
  expect(tinybird.calls).toEqual([
    "analysis_run_attention_evidence",
    "analysis_run_attention_evidence",
  ]);
});

it("recovers a missing snapshot and recomputes only the Run whose evidence or config moved", async () => {
  const runs = [RUN, { ...RUN, runId: "run_other" }];
  tinybird.missing.add(RUN_ID);
  await read(APP_ID, runs);
  await runDurableObjectAlarm(stub());
  expect((await read(APP_ID, runs)).map(({ reading }) => reading.state)).toEqual([
    "unavailable",
    "ready",
  ]);
  tinybird.missing.delete(RUN_ID);
  vi.setSystemTime(NOW + 31_000);
  await runDurableObjectAlarm(stub());
  expect((await read(APP_ID, runs)).map(({ reading }) => reading.state)).toEqual([
    "ready",
    "ready",
  ]);

  tinybird.calls.length = 0;
  tinybird.versions.set(RUN_ID, "late-fact-at-same-cutoff");
  expect((await read(APP_ID, runs))[0]?.reading).toEqual({
    state: "unavailable",
    reason: "stale",
  });
  await runDurableObjectAlarm(stub());
  expect((await read(APP_ID, runs))[0]?.reading.state).toBe("ready");
  expect(tinybird.calls.filter((pipe) => pipe === "analysis_run_inputs")).toHaveLength(1);

  tinybird.configs.set(RUN_ID, { hash: `sha256:${"b".repeat(64)}`, version: "analysis-v2" });
  expect((await read(APP_ID, runs))[0]?.reading).toEqual({
    state: "unavailable",
    reason: "stale",
  });
  await runDurableObjectAlarm(stub());
  expect((await read(APP_ID, runs))[0]?.reading.state).toBe("ready");
  expect(tinybird.calls.filter((pipe) => pipe === "analysis_run_inputs")).toHaveLength(2);
});

it("revalidates evidence before publishing a computed summary", async () => {
  await read(APP_ID);
  tinybird.pauseInputs = async () => {
    tinybird.versions.set(RUN_ID, "arrived-while-computing");
  };
  await runDurableObjectAlarm(stub());
  expect((await read(APP_ID))[0]?.reading).toEqual({ state: "unavailable", reason: "missing" });

  tinybird.pauseInputs = undefined;
  vi.setSystemTime(NOW + 31_000);
  await runDurableObjectAlarm(stub());
  expect((await read(APP_ID))[0]?.reading.state).toBe("ready");
});

it("expires a warmed summary at the same wall-clock boundary as Results", async () => {
  const boundary = Date.parse(shift("2026-09-29T00:00:00.000Z"));
  vi.setSystemTime(boundary - 1);
  await read(APP_ID);
  await runDurableObjectAlarm(stub());
  expect((await read(APP_ID))[0]?.reading.state).toBe("ready");
  vi.setSystemTime(boundary);
  expect((await read(APP_ID))[0]?.reading).toEqual({ state: "unavailable", reason: "stale" });
});

it("fails closed on Entity suppression and physical deletion until it has a fresh summary", async () => {
  await read(APP_ID);
  await runDurableObjectAlarm(stub());
  expect((await read(APP_ID))[0]?.reading.state).toBe("ready");

  for (const operation of ["suppress", "delete"] as const) {
    const privacyRoute = getRoute(
      operation === "suppress"
        ? "entity_analysis_privacy_suppress"
        : "entity_analysis_privacy_delete",
    );
    if (!privacyRoute) throw new Error("Missing Entity privacy route");
    const entityHash = `app-v1:${"1".repeat(64)}`;
    const response = await worker.ControlPlaneEntrypoint.fetch(
      delegatedRequest(
        privacyRoute,
        {
          operation: privacyRoute.id,
          actorId: "privacy_worker",
          appId: APP_ID,
          orgId: null,
          environmentId: null,
        },
        {
          params: { appId: APP_ID },
          body: {
            idType: "user",
            entityFamilyHash: entityHash,
            targetingKeyHashes: [entityHash],
            deleteBeforeTs: WATERMARK,
          },
        },
      ),
    );
    expect(response.status).toBe(200);
    expect((await read(APP_ID))[0]?.reading).toEqual({ state: "unavailable", reason: "stale" });
    await runDurableObjectAlarm(stub());
  }
  expect((await read(APP_ID))[0]?.reading).toEqual({ state: "no_data" });
});

it("keeps colliding Run references in separate App stores and rejects a queued pre-reset publication", async () => {
  await read(APP_ID);
  await runDurableObjectAlarm(stub());
  expect((await read(APP_ID))[0]?.reading.state).toBe("ready");
  expect((await read(OTHER_APP_ID))[0]?.reading).toEqual({
    state: "unavailable",
    reason: "missing",
  });
  await runDurableObjectAlarm(stub(OTHER_APP_ID));

  tinybird.versions.set(RUN_ID, "pending");
  await read(APP_ID);
  await runInDurableObject(stub(), async (instance) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    tinybird.pauseInputs = () => {
      entered.resolve();
      return release.promise;
    };
    const queued = instance.alarm();
    try {
      await entered.promise;
      await instance.reset();
      await instance.read(APP_ID, [RUN]);
    } finally {
      release.resolve();
      await queued;
      tinybird.pauseInputs = undefined;
    }
  });
  expect((await read(APP_ID))[0]?.reading).toEqual({ state: "unavailable", reason: "missing" });

  await runDurableObjectAlarm(stub());
  expect((await read(APP_ID))[0]?.reading.state).toBe("ready");
  await worker.ControlPlaneEntrypoint.purgeAppIdentityAnalytics(APP_ID, ["app-v1"], "reset_1");
  expect((await read(APP_ID))[0]?.reading).toEqual({ state: "unavailable", reason: "missing" });
  expect((await read(OTHER_APP_ID))[0]?.reading.state).toBe("ready");
});
