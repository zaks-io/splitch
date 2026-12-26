import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runApprovalRequestArchival } from "../src/approval-archive";
import { type Harness, ids } from "../src/config-store-harness-core";
import { approvalRowCounts, seedApprovalArchiveFixture } from "./approval-archive-fixture";
import { MemoryApprovalArchiveStore } from "./approval-archive-test-store";
import { makePoolHarness } from "./config-store-pool-harness";

const NOW = new Date("2026-08-07T12:00:00.000Z");
const OLD = "2026-05-01T12:00:00.000Z";

let h: Harness;

beforeEach(async () => {
  h = await makePoolHarness();
});

afterEach(async () => {
  vi.useRealTimers();
  await h.dispose();
});

// Real time on purpose: the store hides a fresh row for READ_LAG_MS, so these
// only pass when the read-back waits. An immediate read finds nothing.
const READ_LAG_MS = 40;
const DELAYS_MS = [25, 25, 25];

describe("Approval Request archive read-back after a fresh append", () => {
  it("finalizes in the same run once the appended row becomes readable", async () => {
    const requestId = "apr_01J00000000000000000000115";
    await seedApprovalArchiveFixture(h.d1, { id: requestId, resolvedAt: OLD });
    const store = new MemoryApprovalArchiveStore();
    store.readLagMs = READ_LAG_MS;

    await expect(
      runApprovalRequestArchival({ repo: h.repo, store, now: NOW, readBackDelaysMs: DELAYS_MS }),
    ).resolves.toBe(1);

    expect(store.appendCalls).toBe(1);
    expect(await approvalRowCounts(h.d1, ids.appId, requestId)).toEqual({
      requests: 0,
      reviews: 0,
    });
  });

  it("waits through a 12-second ingestion lag with the production backoff", async () => {
    const requestId = "apr_01J00000000000000000000118";
    await seedApprovalArchiveFixture(h.d1, { id: requestId, resolvedAt: OLD });
    const store = new MemoryApprovalArchiveStore();
    store.readLagMs = 12_000;
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });

    const sweep = runApprovalRequestArchival({ repo: h.repo, store, now: NOW });
    await vi.waitFor(() => expect(store.events.size).toBe(1));
    await vi.advanceTimersByTimeAsync(12_000);
    expect(await approvalRowCounts(h.d1, ids.appId, requestId)).toEqual({
      requests: 1,
      reviews: 2,
    });
    await vi.advanceTimersByTimeAsync(4_000);

    await expect(sweep).resolves.toBe(1);
    expect(store.appendCalls).toBe(1);
    expect(await approvalRowCounts(h.d1, ids.appId, requestId)).toEqual({
      requests: 0,
      reviews: 0,
    });
  });

  it("keeps every D1 row and fails loudly when the row stays unreadable", async () => {
    const requestId = "apr_01J00000000000000000000116";
    await seedApprovalArchiveFixture(h.d1, { id: requestId, resolvedAt: OLD });
    const store = new MemoryApprovalArchiveStore();
    store.readLagMs = 60_000;

    await expect(
      runApprovalRequestArchival({ repo: h.repo, store, now: NOW, readBackDelaysMs: [5, 5, 5] }),
    ).rejects.toMatchObject({
      failureStepCounts: { read_back_miss: 1 },
      errors: [
        expect.objectContaining({
          cause: expect.objectContaining({
            message: `Approval Request ${requestId} archive verification returned no row`,
          }),
        }),
      ],
    });

    expect(store.getCalls).toBe(4);
    expect(await approvalRowCounts(h.d1, ids.appId, requestId)).toEqual({
      requests: 1,
      reviews: 2,
    });
    // The next run finds the row the first one could not read and finalizes without a second append.
    store.endReadLag();
    await expect(runApprovalRequestArchival({ repo: h.repo, store, now: NOW })).resolves.toBe(1);
    expect(store.appendCalls).toBe(1);
    expect(await approvalRowCounts(h.d1, ids.appId, requestId)).toEqual({
      requests: 0,
      reviews: 0,
    });
  });

  it("reads a fresh append back once, without waiting, after the run's budget is spent", async () => {
    const requestId = "apr_01J00000000000000000000117";
    await seedApprovalArchiveFixture(h.d1, { id: requestId, resolvedAt: OLD });
    const store = new MemoryApprovalArchiveStore();
    store.readLagMs = READ_LAG_MS;

    await expect(
      runApprovalRequestArchival({
        repo: h.repo,
        store,
        now: NOW,
        readBackDelaysMs: DELAYS_MS,
        readBackBudgetMs: 0,
      }),
    ).rejects.toMatchObject({
      failureStepCounts: { read_back_miss: 1 },
      errors: [
        expect.objectContaining({
          cause: expect.objectContaining({
            message: `Approval Request ${requestId} archive verification returned no row`,
          }),
        }),
      ],
    });

    expect(store.getCalls).toBe(2);
    expect(await approvalRowCounts(h.d1, ids.appId, requestId)).toEqual({
      requests: 1,
      reviews: 2,
    });
  });
});
