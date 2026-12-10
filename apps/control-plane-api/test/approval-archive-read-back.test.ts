import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
  await h.dispose();
});

describe("Approval Request archive read-back after a fresh append", () => {
  it("finalizes in the same run when a fresh append becomes readable after a lag", async () => {
    const requestId = "apr_01J00000000000000000000115";
    await seedApprovalArchiveFixture(h.d1, { id: requestId, resolvedAt: OLD });
    const store = new MemoryApprovalArchiveStore();
    store.emptyReadsAfterAppend = 2;

    await expect(
      runApprovalRequestArchival({ repo: h.repo, store, now: NOW, readBackDelaysMs: [1, 1, 1] }),
    ).resolves.toBe(1);

    expect(store.appendCalls).toBe(1);
    expect(store.getCalls).toBe(4);
    expect(await approvalRowCounts(h.d1, ids.appId, requestId)).toEqual({
      requests: 0,
      reviews: 0,
    });
  });

  it("keeps every D1 row and fails loudly when a fresh append never becomes readable", async () => {
    const requestId = "apr_01J00000000000000000000116";
    await seedApprovalArchiveFixture(h.d1, { id: requestId, resolvedAt: OLD });
    const store = new MemoryApprovalArchiveStore();
    store.emptyReadsAfterAppend = 3;

    await expect(
      runApprovalRequestArchival({ repo: h.repo, store, now: NOW, readBackDelaysMs: [1, 1, 1] }),
    ).rejects.toMatchObject({
      errors: [
        expect.objectContaining({
          cause: expect.objectContaining({
            message: `Approval Request ${requestId} archive verification returned no row`,
          }),
        }),
      ],
    });

    expect(await approvalRowCounts(h.d1, ids.appId, requestId)).toEqual({
      requests: 1,
      reviews: 2,
    });
    // The next run finds the row the first one could not read yet and finalizes without a second append.
    await expect(
      runApprovalRequestArchival({ repo: h.repo, store, now: NOW, readBackDelaysMs: [1, 1, 1] }),
    ).resolves.toBe(1);
    expect(store.appendCalls).toBe(1);
    expect(await approvalRowCounts(h.d1, ids.appId, requestId)).toEqual({
      requests: 0,
      reviews: 0,
    });
  });
});
