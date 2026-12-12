import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports as worker } from "cloudflare:workers";
import { getRoute } from "@splitch/contracts";
import { delegatedRequest } from "@splitch/worker-runtime";
import { expect, it, vi } from "vitest";
import {
  APP_ID,
  ENVIRONMENT_ID,
  EXPERIMENT_ID,
  OTHER_APP_ID,
  RUN_ID,
} from "../src/results-test-support";
import { NOW, shift, WATERMARK } from "./run-attention-fixture";
import { read, setupRunAttention, stub } from "./run-attention-harness";

const RUN = { environmentId: ENVIRONMENT_ID, experimentId: EXPERIMENT_ID, runId: RUN_ID };
const route = getRoute("analysis_run_attention_batch");
if (!route) throw new Error("Missing Run attention route");
const attentionRoute = route;

const fixture = setupRunAttention();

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

it("blocks direct public access and enforces delegated App and Environment scope", async () => {
  const publicResponse = await worker.default.fetch(request(APP_ID, [RUN]));
  expect(publicResponse.status).toBe(404);
  const wrongApp = await worker.ControlPlaneEntrypoint.fetch(request(APP_ID, [RUN], OTHER_APP_ID));
  expect(wrongApp.status).toBe(500);
  const wrongEnvironment = await worker.ControlPlaneEntrypoint.fetch(
    request(APP_ID, [RUN], APP_ID, "env_wrong"),
  );
  expect(wrongEnvironment.status).toBe(403);
  expect(fixture.current.calls).toEqual([]);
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
  expect(fixture.current.calls).toEqual(["analysis_run_attention_evidence"]);

  fixture.current.probeSizes.length = 0;
  await expect(runDurableObjectAlarm(stub())).resolves.toBe(true);
  expect(fixture.current.calls.filter((pipe) => pipe === "analysis_run_inputs")).toHaveLength(4);
  for (let batch = 1; batch < 50; batch += 1) await runDurableObjectAlarm(stub());

  expect(fixture.current.probeSizes.reduce((total, n) => total + n, 0)).toBe(400);

  fixture.current.calls.length = 0;
  const first = await read(APP_ID, runs);
  expect(first).toHaveLength(200);
  expect(first.every(({ reading }) => reading.state === "ready")).toBe(true);
  expect(await read(APP_ID, runs)).toEqual(first);
  expect(fixture.current.calls).toEqual([
    "analysis_run_attention_evidence",
    "analysis_run_attention_evidence",
  ]);
  const [changed, absent, unsupported] = runs;
  if (!changed || !absent || !unsupported) throw new Error("Missing Run fixture");
  fixture.current.versions.set(changed.runId, "moved-with-bad-input");
  fixture.current.faults.set(changed.runId, "invalid_analysis_inputs");
  fixture.current.missing.add(absent.runId);
  fixture.current.configs.set(unsupported.runId, { hash: "unsupported", version: "analysis-v999" });
  const partial = (await read(APP_ID, runs)).map(({ reading }) => reading.state);
  expect(partial.slice(0, 3)).toEqual(["unavailable", "no_data", "unavailable"]);
  expect(partial.slice(3)).toEqual(Array(197).fill("ready"));
  await runDurableObjectAlarm(stub());
  const degraded = await read(APP_ID, runs);
  expect(degraded[0]?.reading).toEqual({
    state: "unavailable",
    reason: "invalid_analysis_inputs",
    retryable: false,
  });
  expect(degraded[2]?.reading).toEqual({
    state: "unavailable",
    reason: "unsupported_analysis_version",
    retryable: false,
  });
  expect(fixture.current.calls.filter((pipe) => pipe === "analysis_run_inputs")).toHaveLength(1);
});

it("recovers a missing snapshot and recomputes only the Run whose evidence or config moved", async () => {
  const runs = [RUN, { ...RUN, runId: "run_other" }];
  fixture.current.missing.add(RUN_ID);
  await read(APP_ID, runs);
  await runDurableObjectAlarm(stub());
  expect((await read(APP_ID, runs)).map(({ reading }) => reading.state)).toEqual([
    "no_data",
    "ready",
  ]);
  fixture.current.missing.delete(RUN_ID);
  expect((await read(APP_ID, runs))[0]?.reading).toMatchObject({
    state: "unavailable",
    reason: "missing",
    retryable: true,
  });
  await runDurableObjectAlarm(stub());
  expect((await read(APP_ID, runs)).map(({ reading }) => reading.state)).toEqual([
    "ready",
    "ready",
  ]);

  fixture.current.calls.length = 0;
  fixture.current.versions.set(RUN_ID, "late-fact-at-same-cutoff");
  expect((await read(APP_ID, runs))[0]?.reading).toEqual({
    state: "unavailable",
    reason: "stale",
    retryable: true,
  });
  await runDurableObjectAlarm(stub());
  expect((await read(APP_ID, runs))[0]?.reading.state).toBe("ready");
  expect(fixture.current.calls.filter((pipe) => pipe === "analysis_run_inputs")).toHaveLength(1);

  fixture.current.configs.set(RUN_ID, { hash: `sha256:${"b".repeat(64)}`, version: "analysis-v2" });
  expect((await read(APP_ID, runs))[0]?.reading).toEqual({
    state: "unavailable",
    reason: "stale",
    retryable: true,
  });
  await runDurableObjectAlarm(stub());
  expect((await read(APP_ID, runs))[0]?.reading.state).toBe("ready");
  expect(fixture.current.calls.filter((pipe) => pipe === "analysis_run_inputs")).toHaveLength(2);
});

it("revalidates evidence before publishing a computed summary", async () => {
  await read(APP_ID);
  fixture.current.pauseInputs = async () => {
    fixture.current.versions.set(RUN_ID, "arrived-while-computing");
  };
  await runDurableObjectAlarm(stub());
  expect((await read(APP_ID))[0]?.reading).toEqual({
    state: "unavailable",
    reason: "missing",
    retryable: true,
  });

  fixture.current.pauseInputs = undefined;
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
  expect((await read(APP_ID))[0]?.reading).toEqual({
    state: "unavailable",
    reason: "outcome_history_expired",
    retryable: false,
  });
});

it("refreshes only the suppressed Entity’s Run and retains the fresh summary through physical deletion", async () => {
  const runs = [RUN, { ...RUN, runId: "unaffected" }];
  await read(APP_ID, runs);
  await runDurableObjectAlarm(stub());
  expect((await read(APP_ID))[0]?.reading.state).toBe("ready");

  fixture.current.calls.length = 0;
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
    const [affected, sibling] = await read(APP_ID, runs);
    expect(sibling?.reading.state).toBe("ready");
    expect(affected?.reading).toEqual(
      operation === "suppress"
        ? { state: "unavailable", reason: "stale", retryable: true }
        : { state: "no_data" },
    );
    await runDurableObjectAlarm(stub());
  }
  expect(fixture.current.calls.filter((pipe) => pipe === "analysis_run_inputs")).toHaveLength(1);
});

it("keeps colliding Run references in separate App stores and rejects a queued pre-reset publication", async () => {
  await read(APP_ID);
  await runDurableObjectAlarm(stub());
  expect((await read(APP_ID))[0]?.reading.state).toBe("ready");
  expect((await read(OTHER_APP_ID))[0]?.reading).toEqual({
    state: "unavailable",
    reason: "missing",
    retryable: true,
  });
  await runDurableObjectAlarm(stub(OTHER_APP_ID));

  fixture.current.versions.set(RUN_ID, "pending");
  await read(APP_ID);
  await runInDurableObject(stub(), async (instance) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    fixture.current.pauseInputs = () => {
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
      fixture.current.pauseInputs = undefined;
    }
  });
  expect((await read(APP_ID))[0]?.reading).toEqual({
    state: "unavailable",
    reason: "missing",
    retryable: true,
  });

  await runDurableObjectAlarm(stub());
  expect((await read(APP_ID))[0]?.reading.state).toBe("ready");
  await worker.ControlPlaneEntrypoint.purgeAppIdentityAnalytics(APP_ID, ["app-v1"], "reset_1");
  expect((await read(APP_ID))[0]?.reading).toEqual({
    state: "unavailable",
    reason: "missing",
    retryable: true,
  });
  expect((await read(OTHER_APP_ID))[0]?.reading.state).toBe("ready");
});
