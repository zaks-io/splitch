import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { StatsEngine } from "@splitch/stats";
import { expect, it, vi } from "vitest";
import { APP_ID, RUN_ID } from "../src/results-test-support";
import { NOW } from "./run-attention-fixture";
import { RUN, read, setupRunAttention, stub } from "./run-attention-harness";

const fixture = setupRunAttention();
const RECHECK_MS = 15 * 60 * 1_000;
const LEASE_MS = 24 * 60 * 60 * 1_000;

it("keeps a summary warm beyond an hour and removes it when idle for 24 hours", async () => {
  await read(APP_ID);
  await runDurableObjectAlarm(stub());

  vi.setSystemTime(NOW + 61 * 60 * 1_000);
  await runDurableObjectAlarm(stub());
  expect((await read(APP_ID))[0]?.reading.state).toBe("ready");

  vi.setSystemTime(NOW + LEASE_MS - RECHECK_MS);
  await runDurableObjectAlarm(stub());
  await runInDurableObject(stub(), (_instance, state) => {
    expect(state.storage.sql.exec("SELECT next_attempt FROM runs").one().next_attempt).toBeNull();
  });

  fixture.current.calls.length = 0;
  vi.setSystemTime(NOW + LEASE_MS);
  await expect(runDurableObjectAlarm(stub())).resolves.toBe(true);
  await expect(runDurableObjectAlarm(stub())).resolves.toBe(false);
  expect(fixture.current.calls).toEqual([]);
  expect((await read(APP_ID))[0]?.reading).toEqual({
    state: "unavailable",
    reason: "missing",
    retryable: true,
  });
});

it("probes unchanged evidence at 15 minutes and publishes changed evidence before the next read", async () => {
  const runs = [RUN, { ...RUN, runId: "healthy_run" }];
  await read(APP_ID, runs);
  await runDurableObjectAlarm(stub());
  fixture.current.calls.length = 0;

  vi.setSystemTime(NOW + RECHECK_MS);
  await runDurableObjectAlarm(stub());
  expect(fixture.current.calls).toEqual(["analysis_run_attention_evidence"]);

  fixture.current.calls.length = 0;
  fixture.current.versions.set(RUN_ID, "hourly-snapshot-copy");
  vi.setSystemTime(NOW + 2 * RECHECK_MS);
  await runDurableObjectAlarm(stub());
  expect(fixture.current.calls.filter((pipe) => pipe === "analysis_run_inputs")).toHaveLength(1);
  expect((await read(APP_ID, runs)).map(({ reading }) => reading.state)).toEqual([
    "ready",
    "ready",
  ]);
});

it.each(["invalid_analysis_inputs", "analysis_provenance"] as const)(
  "refreshes healthy Runs and retries %s only when evidence changes",
  async (reason) => {
    const runs = [RUN, { ...RUN, runId: "healthy_run" }];
    fixture.current.faults.set(RUN_ID, reason);
    await read(APP_ID, runs);
    await runDurableObjectAlarm(stub());
    const readings = await read(APP_ID, runs);
    expect(readings[0]?.reading).toEqual({ state: "unavailable", reason, retryable: false });
    expect(readings[1]?.reading.state).toBe("ready");

    fixture.current.calls.length = 0;
    vi.setSystemTime(NOW + RECHECK_MS);
    await runDurableObjectAlarm(stub());
    expect(fixture.current.calls).toEqual(["analysis_run_attention_evidence"]);

    fixture.current.faults.delete(RUN_ID);
    fixture.current.versions.set(RUN_ID, "repaired");
    await read(APP_ID, runs);
    await runDurableObjectAlarm(stub());
    expect((await read(APP_ID, runs))[0]?.reading.state).toBe("ready");
    expect(fixture.current.calls.filter((pipe) => pipe === "analysis_run_inputs")).toHaveLength(1);
  },
);

it("retains a Stats Engine refusal until the evidence changes", async () => {
  const analyze = vi
    .spyOn(StatsEngine, "analyze")
    .mockRejectedValueOnce(new Error("invalid fitted input"));
  try {
    await read(APP_ID);
    await runDurableObjectAlarm(stub());
    expect((await read(APP_ID))[0]?.reading).toEqual({
      state: "unavailable",
      reason: "invalid_analysis_inputs",
      retryable: false,
    });
    vi.setSystemTime(NOW + RECHECK_MS);
    await runDurableObjectAlarm(stub());
    expect(analyze).toHaveBeenCalledTimes(1);

    fixture.current.versions.set(RUN_ID, "repaired");
    vi.setSystemTime(NOW + 2 * RECHECK_MS);
    await runDurableObjectAlarm(stub());
    expect((await read(APP_ID))[0]?.reading.state).toBe("ready");
    expect(analyze).toHaveBeenCalledTimes(2);
  } finally {
    analyze.mockRestore();
  }
});

it("retries a transient failure after backoff without waiting for evidence to change", async () => {
  fixture.current.faults.set(RUN_ID, "analysis_unavailable");
  await read(APP_ID);
  await runDurableObjectAlarm(stub());
  expect((await read(APP_ID))[0]?.reading).toEqual({
    state: "unavailable",
    reason: "analysis_unavailable",
    retryable: true,
  });
  fixture.current.faults.delete(RUN_ID);
  fixture.current.calls.length = 0;
  vi.setSystemTime(NOW + 31_000);
  await runDurableObjectAlarm(stub());
  expect((await read(APP_ID))[0]?.reading.state).toBe("ready");
  expect(fixture.current.calls.filter((pipe) => pipe === "analysis_run_inputs")).toHaveLength(1);
});

it("backs off repeated retryable failures up to the 15-minute recheck cap", async () => {
  fixture.current.faults.set(RUN_ID, "analysis_unavailable");
  await read(APP_ID);
  let now = NOW;
  const expectedDelays = [30_000, 60_000, 120_000, 240_000, 480_000, RECHECK_MS, RECHECK_MS];
  for (const expectedDelay of expectedDelays) {
    await runDurableObjectAlarm(stub());
    await runInDurableObject(stub(), (_instance, state) => {
      const row = state.storage.sql
        .exec<{ next_attempt: number }>("SELECT next_attempt FROM runs")
        .one();
      expect(row.next_attempt).toBe(now + expectedDelay);
    });
    now += expectedDelay;
    vi.setSystemTime(now);
  }
  fixture.current.faults.delete(RUN_ID);
  await runDurableObjectAlarm(stub());
  expect((await read(APP_ID))[0]?.reading.state).toBe("ready");
  await runInDurableObject(stub(), (_instance, state) => {
    const row = state.storage.sql
      .exec<{ retry_count: number }>("SELECT retry_count FROM runs")
      .one();
    expect(row.retry_count).toBe(0);
  });
});

it("batches warm probes and bounds evidence reads when the entire warm backlog changes", async () => {
  const runs = Array.from({ length: 64 }, (_, index) => ({
    ...RUN,
    runId: `run_batch_${index}`,
  }));
  await read(APP_ID, runs);
  for (let pass = 0; pass < 16; pass++) await runDurableObjectAlarm(stub());

  fixture.current.probeSizes.length = 0;
  fixture.current.calls.length = 0;
  vi.setSystemTime(NOW + RECHECK_MS);
  await runDurableObjectAlarm(stub());
  await runDurableObjectAlarm(stub());
  expect(fixture.current.probeSizes).toEqual([50, 14]);
  expect(fixture.current.calls).toEqual(Array(2).fill("analysis_run_attention_evidence"));

  fixture.current.probeSizes.length = 0;
  for (const { runId } of runs) fixture.current.versions.set(runId, "changed");
  vi.setSystemTime(NOW + 2 * RECHECK_MS);
  for (let pass = 0; pass < 16; pass++) {
    fixture.current.calls.length = 0;
    await runDurableObjectAlarm(stub());
    expect(fixture.current.calls.filter((pipe) => pipe === "analysis_run_inputs")).toHaveLength(4);
  }
  // A changed Run may be discovered in a wide sweep, then probed before and after its compute.
  expect(fixture.current.probeSizes.reduce((total, n) => total + n, 0)).toBeLessThanOrEqual(
    3 * runs.length,
  );
  expect((await read(APP_ID, runs)).every(({ reading }) => reading.state === "ready")).toBe(true);
});

it("keeps the reason and retry backoff for a failing Run waiting behind a full alarm", async () => {
  const runs = Array.from({ length: 6 }, (_, index) => ({ ...RUN, runId: `failing_${index}` }));
  for (const { runId } of runs) fixture.current.faults.set(runId, "analysis_unavailable");
  await read(APP_ID, runs);
  await runDurableObjectAlarm(stub());
  await runDurableObjectAlarm(stub());

  vi.setSystemTime(NOW + 30_000);
  await runDurableObjectAlarm(stub());
  const readings = await read(APP_ID, runs);
  for (const { reading } of readings) {
    expect(reading).toEqual({
      state: "unavailable",
      reason: "analysis_unavailable",
      retryable: true,
    });
  }
  await runDurableObjectAlarm(stub());
  await runInDurableObject(stub(), (_instance, state) => {
    const rows = state.storage.sql.exec("SELECT retry_count, next_attempt FROM runs").toArray();
    expect(rows).toEqual(runs.map(() => ({ retry_count: 2, next_attempt: NOW + 90_000 })));
  });
});

it("backs off exponentially when evidence probes fail repeatedly", async () => {
  await read(APP_ID);
  fixture.current.pauseEvidence = () => Promise.reject(new Error("Tinybird 503"));
  let now = NOW;
  try {
    for (const expectedDelay of [30_000, 60_000, 120_000]) {
      await runDurableObjectAlarm(stub());
      await runInDurableObject(stub(), (_instance, state) => {
        const row = state.storage.sql
          .exec<{ next_attempt: number }>("SELECT next_attempt FROM runs")
          .one();
        expect(row.next_attempt).toBe(now + expectedDelay);
      });
      now += expectedDelay;
      vi.setSystemTime(now);
    }
  } finally {
    fixture.current.pauseEvidence = undefined;
  }
  await runDurableObjectAlarm(stub());
  expect((await read(APP_ID))[0]?.reading.state).toBe("ready");
});

it("shares an undispatched probe for identical scope", async () => {
  await read(APP_ID);
  await runDurableObjectAlarm(stub());
  fixture.current.calls.length = 0;
  await runInDurableObject(stub(), async (instance) => {
    const [a, b] = await Promise.all([instance.read(APP_ID, [RUN]), instance.read(APP_ID, [RUN])]);
    expect(a).toEqual(b);
    expect(fixture.current.calls).toEqual(["analysis_run_attention_evidence"]);
  });
});

it("fences a pre-suppression response while an independent reader sees the privacy change", async () => {
  await read(APP_ID);
  await runDurableObjectAlarm(stub());
  fixture.current.calls.length = 0;
  await runInDurableObject(stub(), async (instance) => {
    const dispatched = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    fixture.current.pauseEvidence = () => {
      dispatched.resolve();
      return release.promise;
    };
    const earlier = instance.read(APP_ID, [RUN]);
    const stale = { state: "unavailable", reason: "stale", retryable: true };
    try {
      await dispatched.promise;
      // Tinybird's first response already contains the pre-mutation revision.
      fixture.current.pauseEvidence = undefined;
      fixture.current.versions.set(RUN_ID, "suppression-committed");
      const later = await instance.read(APP_ID, [RUN]);
      expect(later.items[0]?.reading).toEqual(stale);
      expect(fixture.current.calls).toEqual([
        "analysis_run_attention_evidence",
        "analysis_run_attention_evidence",
      ]);
    } finally {
      instance.invalidateEvidence();
      release.resolve();
      expect((await earlier).items[0]?.reading).toEqual(stale);
    }
  });
});
