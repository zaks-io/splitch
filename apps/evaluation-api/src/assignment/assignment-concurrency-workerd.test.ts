import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { signal } from "../first-touch-test-fixtures";
import {
  appId,
  cutoff,
  exposure,
  idType,
  startAssignmentWorker,
  winner,
} from "./assignment-workerd-fixture";

const version = "v1";
const generationId = "reset-or-delete";
let runtime: Awaited<ReturnType<typeof startAssignmentWorker>> | undefined;
let persistence: string | undefined;

afterEach(async () => {
  await runtime?.dispose();
  runtime = undefined;
  if (persistence) await rm(persistence, { recursive: true, force: true });
  persistence = undefined;
});

async function start(...args: Parameters<typeof startAssignmentWorker>) {
  runtime = await startAssignmentWorker(...args);
  return runtime;
}

it("completes 200 concurrent distinct-Entity first touches through one App inventory", async () => {
  let inFlight = 0;
  let peak = 0;
  const harness = await start({
    async beforeReserve() {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 8));
      inFlight -= 1;
    },
  });
  const count = 200;
  const started = performance.now();
  const results = await Promise.all(
    Array.from({ length: count }, (_, i) => harness.firstTouch(exposure(`v1:entity-${i}`))),
  );
  const elapsed = performance.now() - started;
  expect(results).toEqual(Array.from({ length: count }, () => winner("primary")));
  expect(harness.delivered).toBe(count);
  console.info(
    `workerd: ${count} first touches in ${elapsed.toFixed(0)} ms, ${((count * 1_000) / elapsed).toFixed(0)}/s, peak ${peak} concurrent Entity reservations`,
  );
  expect(peak).toBeGreaterThan(1);
});

it("preserves the first winner and every sibling while coalescing a 50-write burst", async () => {
  const harness = await start();
  const hash = "v1:shared";
  const initial = await harness.reserve(exposure(hash, "primary", "control"));
  const writes = [
    exposure(hash, "primary", "treatment"),
    ...Array.from({ length: 49 }, (_, i) => exposure(hash, `experiment-${i}`)),
  ];
  const started = performance.now();
  const [first, ...others] = await Promise.all([
    harness.deliver(exposure(hash, "primary", "control"), initial),
    ...writes.map((input) => harness.firstTouch(input)),
  ]);
  expect(first).toEqual(winner("primary", "control"));
  expect(others[0]).toEqual(first);
  expect(harness.delivered).toBe(50);
  const exported = await harness.exportWinners(hash);
  expect(Object.keys(exported.assignments)).toHaveLength(50);
  expect(exported.assignments).toMatchObject({
    primary: winner("primary", "control"),
    "experiment-0": winner("experiment-0"),
    "experiment-48": winner("experiment-48"),
  });
  await vi.waitFor(
    async () => {
      expect((await harness.projection(hash))?.data).toEqual(exported.assignments);
    },
    { timeout: 4_000 },
  );
  expect(harness.projectionAttempts.length).toBeLessThan(writes.length);
  for (const [index, attemptAt] of harness.projectionAttempts.entries()) {
    const previous = harness.projectionAttempts[index - 1];
    if (previous !== undefined) expect(attemptAt - previous).toBeGreaterThanOrEqual(1_000);
  }
  console.info(
    `workerd: 50 winners, ${harness.projectionAttempts.length} KV writes; handoffs and projection converged in ${(performance.now() - started).toFixed(0)} ms`,
  );
});

it("recovers failed KV publication after a workerd restart without resending the Exposure", async () => {
  await mkdir("dist", { recursive: true });
  persistence = await mkdtemp(join(process.cwd(), "dist", "assignment-recovery-"));
  const failed = signal();
  const harness = await start(
    {
      failPut(attempt) {
        if (attempt === 1) failed.resolve();
        // Leave every attempt before the restart uncommitted, even on a slow runner.
        return true;
      },
    },
    persistence,
  );
  const input = exposure("v1:retry");
  expect(await harness.firstTouch(input)).toEqual(winner("primary"));
  await failed.promise;
  expect(await harness.projection("v1:retry")).toBeNull();
  expect(await harness.exportWinners("v1:retry")).toMatchObject({
    assignments: { primary: winner("primary") },
  });
  expect(harness.projectionAttempts.length).toBeGreaterThanOrEqual(1);
  expect(harness.delivered).toBe(1);
  await harness.dispose();
  runtime = undefined;
  const restarted = await start({}, persistence);
  await vi.waitFor(
    async () => {
      expect((await restarted.projection("v1:retry"))?.data).toEqual({
        primary: winner("primary"),
      });
    },
    { timeout: 4_000 },
  );
  expect(restarted.projectionAttempts).toHaveLength(1);
  expect(restarted.delivered).toBe(0);
});

it.each(["reset", "delete"])(
  "drains admitted reservations before App %s and fences late work",
  async (mode) => {
    const entered = signal();
    const release = signal();
    const freezeQueued = signal();
    let blockReservation = false;
    const harness = await start({
      onFreezeQueued: freezeQueued.resolve,
      async beforeReserve() {
        if (!blockReservation) return;
        entered.resolve();
        await release.promise;
      },
    });
    const future = exposure("v1:admitted", "future", "control", cutoff + 1);
    await harness.firstTouch(future);
    blockReservation = true;
    const old = exposure("v1:admitted");
    const reservation = harness.reserve(old);
    try {
      await entered.promise;
      const freeze = harness.inventory.beginDeletion(appId, generationId, cutoff);
      let frozen = false;
      void freeze.then(() => {
        frozen = true;
      });
      await freezeQueued.promise;
      expect(frozen).toBe(false);
      const late = harness.reserve(exposure("v1:late"));
      const unknown = await harness.inventoryStub.fetch("https://inventory.local/toString");
      expect(unknown.status).toBe(404);
      release.resolve();
      const admitted = await reservation;
      expect(admitted.status).toBe("reserved");
      await freeze;
      expect(await late).toEqual({ status: "suppressed" });
      expect((await harness.inventory.status(appId)).entities).toEqual([
        { idType, targetingKeyHash: "v1:admitted" },
      ]);
      if (mode === "reset") {
        await harness.purge("v1:admitted", "/reset-app", { destroyedVersions: [version] });
        await harness.inventory.markEntityPurged(appId, {
          idType,
          targetingKeyHash: "v1:admitted",
        });
        await harness.inventory.completeIdentityReset(appId, generationId, "v2");
        expect(await harness.reserve(old)).toEqual({ status: "suppressed" });
        expect(await harness.firstTouch(exposure("v2:admitted"))).toEqual(winner("primary"));
      } else {
        await harness.inventory.markD1Deleted(appId, generationId, cutoff);
        await harness.inventory.finalizeDeletion(appId, generationId, cutoff);
        expect(await harness.reserve(exposure("v1:later"))).toEqual({ status: "suppressed" });
      }
      expect(await harness.deliver(old, admitted)).toBeNull();
      await harness.runAlarm("v1:admitted");
      expect(await harness.projection("v1:admitted")).toBeNull();
      expect(await harness.exportWinners("v1:admitted")).toMatchObject({ assignments: {} });
    } finally {
      release.resolve();
    }
  },
);

it("drains an in-flight projection before Entity deletion and preserves newer winners", async () => {
  const publishing = signal();
  const release = signal();
  const harness = await start({
    async beforePut() {
      publishing.resolve();
      await release.promise;
    },
  });
  const hash = "v1:cutoff";
  const old = exposure(hash);
  const newer = exposure(hash, "newer", "control", cutoff + 1);
  try {
    await harness.firstTouch(old);
    const newerTouch = harness.firstTouch(newer);
    await publishing.promise;
    const purge = harness.purge(hash, "/delete", { deleteBeforeTsMs: cutoff });
    release.resolve();
    await Promise.all([newerTouch, purge]);
    expect(await harness.exportWinners(hash)).toMatchObject({
      assignments: { newer: winner("newer", "control") },
    });
    expect(await harness.reserve(old)).toEqual({ status: "suppressed" });
    await vi.waitFor(
      async () => {
        expect((await harness.projection(hash))?.data).toEqual({
          newer: winner("newer", "control"),
        });
      },
      { timeout: 4_000 },
    );
    expect(harness.delivered).toBe(2);
  } finally {
    release.resolve();
  }
});

it("retries a fenced KV deletion when the readiness proof cannot be read", async () => {
  const harness = await start({ failProofRead: true, failFirstDelete: true });
  const hash = "v1:recover-purge";
  await harness.seedLegacy(hash, { earlier: winner("earlier") });
  await expect(harness.purge(hash, "/delete", { deleteBeforeTsMs: cutoff })).rejects.toThrow();
  expect((await harness.projection(hash))?.data).toEqual({ earlier: winner("earlier") });
  await vi.waitFor(
    async () => {
      expect(await harness.projection(hash)).toBeNull();
    },
    { timeout: 4_000 },
  );
  expect(harness.delivered).toBe(0);
});
